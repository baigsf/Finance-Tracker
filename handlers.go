package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	sessionCookieName = "finance_tracker_session"
	sessionTTLSec     = 60 * 60 * 24 * 30 // 30 days
	defaultMaxBody    = 1 << 20           // 1 MiB
	importMaxBody     = 5 << 20           // 5 MiB
)

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string { return e.message }

func httpErr(status int, message string) error {
	return &httpError{status: status, message: message}
}

/* ------------------------------------------------------------------ */
/* logger                                                              */
/* ------------------------------------------------------------------ */

type logLevel int

const (
	levelDebug logLevel = 10
	levelInfo  logLevel = 20
	levelWarn  logLevel = 30
	levelError logLevel = 40
)

type Logger struct {
	level     logLevel
	levelName string
	logHealth bool
}

func NewLogger(levelName string, logHealth bool) *Logger {
	name := strings.ToLower(strings.TrimSpace(levelName))
	lvl := levelInfo
	switch name {
	case "debug":
		lvl = levelDebug
	case "info":
		lvl = levelInfo
	case "warn":
		lvl = levelWarn
	case "error":
		lvl = levelError
	default:
		name = "info"
		lvl = levelInfo
	}
	return &Logger{level: lvl, levelName: name, logHealth: logHealth}
}

func (l *Logger) write(lvl logLevel, tag, msg string, kv ...any) {
	if lvl < l.level {
		return
	}
	var b strings.Builder
	b.Grow(64 + len(msg) + len(kv)*16)
	b.WriteByte('[')
	b.WriteString(tag)
	b.WriteString("] ")
	b.WriteString(msg)
	for i := 0; i+1 < len(kv); i += 2 {
		key, ok := kv[i].(string)
		if !ok || key == "" {
			continue
		}
		val := fmt.Sprint(kv[i+1])
		if val == "" {
			continue
		}
		b.WriteByte(' ')
		b.WriteString(key)
		b.WriteByte('=')
		if strings.ContainsAny(val, " \t\n\r") {
			b.WriteByte('"')
			b.WriteString(strings.ReplaceAll(val, `"`, `\"`))
			b.WriteByte('"')
		} else {
			b.WriteString(val)
		}
	}
	b.WriteByte('\n')
	if lvl >= levelWarn {
		_, _ = os.Stderr.WriteString(b.String())
	} else {
		_, _ = os.Stdout.WriteString(b.String())
	}
}

func (l *Logger) Debug(msg string, kv ...any) { l.write(levelDebug, "DEBUG", msg, kv...) }
func (l *Logger) Info(msg string, kv ...any)  { l.write(levelInfo, "INFO", msg, kv...) }
func (l *Logger) Warn(msg string, kv ...any)  { l.write(levelWarn, "WARN", msg, kv...) }
func (l *Logger) Error(msg string, kv ...any) { l.write(levelError, "ERROR", msg, kv...) }

/* ------------------------------------------------------------------ */
/* server handler                                                      */
/* ------------------------------------------------------------------ */

type Server struct {
	store         *Store
	static        *StaticHandler
	log           *Logger
	startedAt     time.Time
	basicUser     string
	basicExpected []byte
}

func NewServer(store *Store, static *StaticHandler, logger *Logger, basicUser, basicPass string) *Server {
	var expected []byte
	if basicUser != "" {
		expected = []byte(basicUser + ":" + basicPass)
	}
	return &Server{
		store:         store,
		static:        static,
		log:           logger,
		startedAt:     time.Now(),
		basicUser:     basicUser,
		basicExpected: expected,
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (sr *statusRecorder) WriteHeader(code int) {
	if !sr.wroteHeader {
		sr.status = code
		sr.wroteHeader = true
	}
	sr.ResponseWriter.WriteHeader(code)
}

func (sr *statusRecorder) Write(b []byte) (int, error) {
	if !sr.wroteHeader {
		sr.status = http.StatusOK
		sr.wroteHeader = true
	}
	return sr.ResponseWriter.Write(b)
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	sr := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
	pathname := r.URL.Path

	var sessionUser *SessionUser
	err := s.dispatch(sr, r, &sessionUser)
	if err != nil {
		var he *httpError
		if errors.As(err, &he) {
			if !sr.wroteHeader {
				writeJSON(sr, he.status, map[string]string{"error": he.message})
			}
		} else {
			s.log.Error("Unhandled request error", "method", r.Method, "path", pathname, "error", err.Error())
			if !sr.wroteHeader {
				writeJSON(sr, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
			}
		}
	}

	if pathname == "/api/health" && sr.status < 400 && !s.log.logHealth {
		return
	}

	ms := fmt.Sprintf("%.1fms", float64(time.Since(start).Microseconds())/1000.0)
	user := ""
	if sessionUser != nil {
		user = sessionUser.Username
	} else if u := s.getSessionUser(r); u != nil {
		user = u.Username
	}

	msg := r.Method + " " + pathname
	switch {
	case sr.status >= 500:
		s.log.Error(msg, "status", sr.status, "ms", ms, "ip", getClientIP(r), "user", user)
	case sr.status >= 400:
		s.log.Warn(msg, "status", sr.status, "ms", ms, "ip", getClientIP(r), "user", user)
	case isStaticAssetPath(pathname):
		s.log.Debug(msg, "status", sr.status, "ms", ms, "ip", getClientIP(r), "user", user)
	default:
		s.log.Info(msg, "status", sr.status, "ms", ms, "ip", getClientIP(r), "user", user)
	}
}

func (s *Server) dispatch(w http.ResponseWriter, r *http.Request, sessionOut **SessionUser) error {
	pathname := r.URL.Path
	if pathname == "/api/health" {
		uptime := int64(time.Since(s.startedAt).Seconds() + 0.5)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uptime": uptime})
		return nil
	}

	if !s.isBasicAuthorized(r) {
		w.Header().Set("WWW-Authenticate", `Basic realm="Finance Tracker", charset="UTF-8"`)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte("Authentication required.\n"))
		return nil
	}

	if strings.HasPrefix(pathname, "/api/") {
		return s.handleAPI(w, r, pathname, sessionOut)
	}

	return s.static.Serve(w, r, pathname)
}

func (s *Server) isBasicAuthorized(r *http.Request) bool {
	if s.basicUser == "" {
		return true
	}
	header := r.Header.Get("Authorization")
	if len(header) < 6 || !strings.EqualFold(header[:6], "basic ") {
		return false
	}
	given, err := base64.StdEncoding.DecodeString(strings.TrimSpace(header[6:]))
	if err != nil || len(given) != len(s.basicExpected) {
		return false
	}
	return subtle.ConstantTimeCompare(given, s.basicExpected) == 1
}

/* ------------------------------------------------------------------ */
/* api routing                                                         */
/* ------------------------------------------------------------------ */

func (s *Server) handleAPI(w http.ResponseWriter, r *http.Request, pathname string, sessionOut **SessionUser) error {
	trimmed := strings.Trim(pathname, "/")
	parts := strings.Split(trimmed, "/")
	resource := ""
	id := ""
	if len(parts) >= 2 {
		resource = parts[1]
	}
	if len(parts) >= 3 {
		id = parts[2]
	}

	if resource == "auth" {
		return s.handleAuthAPI(w, r, id, sessionOut)
	}

	user := s.getSessionUser(r)
	if user == nil {
		return httpErr(http.StatusUnauthorized, "Authentication required")
	}
	*sessionOut = user
	actor := user.Username

	switch resource {
	case "state":
		if r.Method == http.MethodGet {
			compact, gz := s.store.StatePayload()
			writeRawJSON(w, r, http.StatusOK, compact, gz)
			return nil
		}

	case "export":
		if r.Method == http.MethodGet {
			pretty, cards, subs, links, loans := s.store.ExportPayload()
			s.log.Info("Backup exported", "user", actor, "cards", cards, "subscriptions", subs, "quickLinks", links, "studentLoans", loans)
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Content-Disposition", `attachment; filename="finance-tracker-backup.json"`)
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Length", strconv.Itoa(len(pretty)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(pretty)
			return nil
		}

	case "import":
		if r.Method == http.MethodPost {
			raw, err := readBody(w, r, importMaxBody)
			if err != nil {
				return err
			}
			compact, gz, currency, cards, subs, links, loans, err := s.store.ImportState(raw)
			if err != nil {
				return err
			}
			s.log.Info("Backup imported", "user", actor, "currency", currency, "cards", cards, "subscriptions", subs, "quickLinks", links, "studentLoans", loans)
			writeRawJSON(w, r, http.StatusOK, compact, gz)
			return nil
		}

	case "settings":
		if r.Method == http.MethodPut {
			var body struct {
				Currency string `json:"currency"`
			}
			if err := readJSON(w, r, defaultMaxBody, &body); err != nil {
				return err
			}
			compact, gz, currency := s.store.UpdateSettings(body.Currency)
			s.log.Info("Settings updated", "user", actor, "currency", currency)
			writeRawJSON(w, r, http.StatusOK, compact, gz)
			return nil
		}

	case "subscriptions":
		if r.Method == http.MethodPost {
			var in subInput
			if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
				return err
			}
			sub, compact, gz, err := s.store.CreateSubscription(in)
			if err != nil {
				return err
			}
			s.log.Info("Subscription created", "user", actor, "id", sub.ID, "name", sub.Name)
			writeRawJSON(w, r, http.StatusCreated, compact, gz)
			return nil
		}
		if id != "" {
			if r.Method == http.MethodPut {
				var in subInput
				if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
					return err
				}
				sub, compact, gz, err := s.store.UpdateSubscription(id, in)
				if err != nil {
					return err
				}
				s.log.Info("Subscription updated", "user", actor, "id", id, "name", sub.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
			if r.Method == http.MethodDelete {
				removed, compact, gz, err := s.store.DeleteSubscription(id)
				if err != nil {
					return err
				}
				s.log.Info("Subscription deleted", "user", actor, "id", id, "name", removed.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
		}

	case "cards":
		if r.Method == http.MethodPost {
			var in cardInput
			if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
				return err
			}
			card, compact, gz, err := s.store.CreateCard(in)
			if err != nil {
				return err
			}
			s.log.Info("Card created", "user", actor, "id", card.ID, "name", card.Name)
			writeRawJSON(w, r, http.StatusCreated, compact, gz)
			return nil
		}
		if id != "" {
			if r.Method == http.MethodPut {
				var in cardInput
				if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
					return err
				}
				card, compact, gz, err := s.store.UpdateCard(id, in)
				if err != nil {
					return err
				}
				s.log.Info("Card updated", "user", actor, "id", id, "name", card.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
			if r.Method == http.MethodDelete {
				removed, compact, gz, err := s.store.DeleteCard(id)
				if err != nil {
					return err
				}
				s.log.Info("Card deleted", "user", actor, "id", id, "name", removed.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
		}

	case "quick-links":
		if r.Method == http.MethodPost {
			var in quickLinkInput
			if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
				return err
			}
			link, compact, gz, err := s.store.CreateQuickLink(in)
			if err != nil {
				return err
			}
			s.log.Info("Quick link created", "user", actor, "id", link.ID, "name", link.Name)
			writeRawJSON(w, r, http.StatusCreated, compact, gz)
			return nil
		}
		if id != "" {
			if r.Method == http.MethodPut {
				var in quickLinkInput
				if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
					return err
				}
				link, compact, gz, err := s.store.UpdateQuickLink(id, in)
				if err != nil {
					return err
				}
				s.log.Info("Quick link updated", "user", actor, "id", id, "name", link.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
			if r.Method == http.MethodDelete {
				removed, compact, gz, err := s.store.DeleteQuickLink(id)
				if err != nil {
					return err
				}
				s.log.Info("Quick link deleted", "user", actor, "id", id, "name", removed.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
		}

	case "student-loans":
		if r.Method == http.MethodPost {
			var in studentLoanInput
			if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
				return err
			}
			loan, compact, gz, err := s.store.CreateStudentLoan(in)
			if err != nil {
				return err
			}
			s.log.Info("Student loan created", "user", actor, "id", loan.ID, "name", loan.Name)
			writeRawJSON(w, r, http.StatusCreated, compact, gz)
			return nil
		}
		if id != "" {
			if r.Method == http.MethodPut {
				var in studentLoanInput
				if err := readJSON(w, r, defaultMaxBody, &in); err != nil {
					return err
				}
				loan, compact, gz, err := s.store.UpdateStudentLoan(id, in)
				if err != nil {
					return err
				}
				s.log.Info("Student loan updated", "user", actor, "id", id, "name", loan.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
			if r.Method == http.MethodDelete {
				removed, compact, gz, err := s.store.DeleteStudentLoan(id)
				if err != nil {
					return err
				}
				s.log.Info("Student loan deleted", "user", actor, "id", id, "name", removed.Name)
				writeRawJSON(w, r, http.StatusOK, compact, gz)
				return nil
			}
		}
	}

	return httpErr(http.StatusNotFound, "Not found")
}

func (s *Server) handleAuthAPI(w http.ResponseWriter, r *http.Request, action string, sessionOut **SessionUser) error {
	switch action {
	case "me":
		if r.Method == http.MethodGet {
			user := s.getSessionUser(r)
			*sessionOut = user
			writeJSON(w, http.StatusOK, map[string]any{
				"authenticated": user != nil,
				"hasUsers":      s.store.HasUsers(),
				"user":          user,
			})
			return nil
		}

	case "register":
		if r.Method == http.MethodPost {
			var body struct {
				Username string `json:"username"`
				Password string `json:"password"`
			}
			if err := readJSON(w, r, defaultMaxBody, &body); err != nil {
				return err
			}
			user, err := s.store.RegisterUser(body.Username, body.Password)
			if err != nil {
				return err
			}
			*sessionOut = &user
			s.log.Info("User registered", "user", user.Username, "ip", getClientIP(r))
			token := s.signSession(user)
			setSessionCookie(w, r, token, sessionTTLSec)
			writeJSON(w, http.StatusCreated, map[string]any{
				"authenticated": true,
				"hasUsers":      true,
				"user":          user,
			})
			return nil
		}

	case "login":
		if r.Method == http.MethodPost {
			var body struct {
				Username string `json:"username"`
				Password string `json:"password"`
			}
			if err := readJSON(w, r, defaultMaxBody, &body); err != nil {
				return err
			}
			user, ok := s.store.AuthenticateUser(body.Username, body.Password)
			if !ok {
				u := strings.TrimSpace(body.Username)
				if u == "" {
					u = "(empty)"
				}
				s.log.Warn("Login failed", "user", u, "ip", getClientIP(r))
				return httpErr(http.StatusUnauthorized, "Invalid email/username or password")
			}
			*sessionOut = &user
			s.log.Info("User logged in", "user", user.Username, "ip", getClientIP(r))
			token := s.signSession(user)
			setSessionCookie(w, r, token, sessionTTLSec)
			writeJSON(w, http.StatusOK, map[string]any{
				"authenticated": true,
				"hasUsers":      true,
				"user":          user,
			})
			return nil
		}

	case "logout":
		if r.Method == http.MethodPost {
			user := s.getSessionUser(r)
			*sessionOut = user
			actor := "anonymous"
			if user != nil {
				actor = user.Username
			}
			s.log.Info("User logged out", "user", actor, "ip", getClientIP(r))
			setSessionCookie(w, r, "", 0)
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return nil
		}
	}

	return httpErr(http.StatusNotFound, "Not found")
}

/* ------------------------------------------------------------------ */
/* session signing & verification                                      */
/* ------------------------------------------------------------------ */

type sessionPayload struct {
	UID      string `json:"uid"`
	Username string `json:"username"`
	Exp      int64  `json:"exp"`
}

func (s *Server) signSession(user SessionUser) string {
	raw, _ := json.Marshal(sessionPayload{
		UID:      user.ID,
		Username: user.Username,
		Exp:      time.Now().Unix() + sessionTTLSec,
	})
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, s.store.SecretBytes())
	mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + sig
}

func (s *Server) getSessionUser(r *http.Request) *SessionUser {
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return nil
	}
	token := c.Value
	if strings.ContainsRune(token, '%') {
		if unescaped, err := url.QueryUnescape(token); err == nil {
			token = unescaped
		}
	}
	dot := strings.IndexByte(token, '.')
	if dot <= 0 {
		return nil
	}
	payload := token[:dot]
	sig := token[dot+1:]

	mac := hmac.New(sha256.New, s.store.SecretBytes())
	mac.Write([]byte(payload))
	expectedSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))

	if len(sig) != len(expectedSig) || subtle.ConstantTimeCompare([]byte(sig), []byte(expectedSig)) != 1 {
		return nil
	}

	decoded, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return nil
	}
	var data sessionPayload
	if err := json.Unmarshal(decoded, &data); err != nil {
		return nil
	}
	if data.UID == "" || data.Exp == 0 || data.Exp < time.Now().Unix() {
		return nil
	}
	return s.store.LookupUserByID(data.UID)
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, value string, maxAge int) {
	isSecure := strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") || r.TLS != nil
	if maxAge <= 0 {
		// Go's http.Cookie emits Max-Age=0 only when MaxAge < 0.
		maxAge = -1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isSecure,
	})
}

/* ------------------------------------------------------------------ */
/* http helpers                                                        */
/* ------------------------------------------------------------------ */

func readBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, error) {
	if r.Body == nil {
		return []byte("{}"), nil
	}
	lr := http.MaxBytesReader(w, r.Body, limit)
	data, err := io.ReadAll(lr)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, httpErr(http.StatusRequestEntityTooLarge, "Request body too large")
		}
		return nil, httpErr(http.StatusBadRequest, "Invalid JSON body")
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return []byte("{}"), nil
	}
	return data, nil
}

func readJSON(w http.ResponseWriter, r *http.Request, limit int64, dst any) error {
	data, err := readBody(w, r, limit)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return httpErr(http.StatusBadRequest, "Invalid JSON body")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	body, err := json.Marshal(payload)
	if err != nil {
		body = []byte(`{"error":"Internal server error"}`)
		status = http.StatusInternalServerError
	}
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeRawJSON(w http.ResponseWriter, r *http.Request, status int, compact, gz []byte) {
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	if len(gz) > 0 {
		h.Set("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			h.Set("Content-Encoding", "gzip")
			h.Set("Content-Length", strconv.Itoa(len(gz)))
			w.WriteHeader(status)
			_, _ = w.Write(gz)
			return
		}
	}
	h.Set("Content-Length", strconv.Itoa(len(compact)))
	w.WriteHeader(status)
	_, _ = w.Write(compact)
}

func getClientIP(r *http.Request) string {
	if fwd := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); fwd != "" {
		if comma := strings.IndexByte(fwd, ','); comma != -1 {
			return strings.TrimSpace(fwd[:comma])
		}
		return fwd
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return strings.TrimPrefix(host, "::ffff:")
}

func isStaticAssetPath(pathname string) bool {
	lower := strings.ToLower(pathname)
	return strings.HasSuffix(lower, ".css") ||
		strings.HasSuffix(lower, ".js") ||
		strings.HasSuffix(lower, ".svg") ||
		strings.HasSuffix(lower, ".png") ||
		strings.HasSuffix(lower, ".ico") ||
		strings.HasSuffix(lower, ".webmanifest")
}
