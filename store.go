package main

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	defaultColor     = "#8b5cf6"
	defaultCardColor = "#64748b"
	isoTimestampFmt  = "2006-01-02T15:04:05.000Z"
	scryptN          = 16384
	scryptR          = 8
	scryptP          = 1
	scryptKeyLen     = 64
)

type Settings struct {
	Currency string `json:"currency"`
}

type Card struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Last4  string `json:"last4"`
	Color  string `json:"color"`
	Issuer string `json:"issuer"`
}

type Subscription struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	PriceCents  int     `json:"priceCents"`
	Cycle       string  `json:"cycle"`
	NextRenewal *string `json:"nextRenewal"`
	CardID      *string `json:"cardId"`
	Category    string  `json:"category"`
	Notes       string  `json:"notes"`
	Color       string  `json:"color"`
	Active      bool    `json:"active"`
	CreatedAt   string  `json:"createdAt"`
}

type QuickLink struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	URL       string `json:"url"`
	CreatedAt string `json:"createdAt"`
}

type StudentLoan struct {
	ID                   string  `json:"id"`
	Name                 string  `json:"name"`
	Servicer             string  `json:"servicer"`
	LoanType             string  `json:"loanType"`
	BalanceCents         int     `json:"balanceCents"`
	OriginalBalanceCents int     `json:"originalBalanceCents"`
	InterestRate         float64 `json:"interestRate"`
	MonthlyPaymentCents  int     `json:"monthlyPaymentCents"`
	DueDate              *string `json:"dueDate"`
	Status               string  `json:"status"`
	Notes                string  `json:"notes"`
	Color                string  `json:"color"`
	CreatedAt            string  `json:"createdAt"`
}

type State struct {
	Version       int            `json:"version"`
	Settings      Settings       `json:"settings"`
	Cards         []Card         `json:"cards"`
	Subscriptions []Subscription `json:"subscriptions"`
	QuickLinks    []QuickLink    `json:"quickLinks"`
	StudentLoans  []StudentLoan  `json:"studentLoans"`
}

type AuthUser struct {
	ID        string `json:"id"`
	Username  string `json:"username"`
	Salt      string `json:"salt"`
	Hash      string `json:"hash"`
	CreatedAt string `json:"createdAt"`
}

type AuthData struct {
	Secret string     `json:"secret"`
	Users  []AuthUser `json:"users"`
}

type SessionUser struct {
	ID       string `json:"id"`
	Username string `json:"username"`
}

// Raw input structs for flexible JSON parsing matching JS behavior.
type cardInput struct {
	ID     json.RawMessage `json:"id"`
	Name   json.RawMessage `json:"name"`
	Last4  json.RawMessage `json:"last4"`
	Color  json.RawMessage `json:"color"`
	Issuer json.RawMessage `json:"issuer"`
}

type subInput struct {
	ID          json.RawMessage `json:"id"`
	Name        json.RawMessage `json:"name"`
	PriceCents  json.RawMessage `json:"priceCents"`
	Cycle       json.RawMessage `json:"cycle"`
	NextRenewal json.RawMessage `json:"nextRenewal"`
	CardID      json.RawMessage `json:"cardId"`
	Category    json.RawMessage `json:"category"`
	Notes       json.RawMessage `json:"notes"`
	Color       json.RawMessage `json:"color"`
	Active      json.RawMessage `json:"active"`
	CreatedAt   json.RawMessage `json:"createdAt"`
}

type quickLinkInput struct {
	ID        json.RawMessage `json:"id"`
	Name      json.RawMessage `json:"name"`
	URL       json.RawMessage `json:"url"`
	CreatedAt json.RawMessage `json:"createdAt"`
}

type studentLoanInput struct {
	ID                   json.RawMessage `json:"id"`
	Name                 json.RawMessage `json:"name"`
	Servicer             json.RawMessage `json:"servicer"`
	LoanType             json.RawMessage `json:"loanType"`
	BalanceCents         json.RawMessage `json:"balanceCents"`
	OriginalBalanceCents json.RawMessage `json:"originalBalanceCents"`
	InterestRate         json.RawMessage `json:"interestRate"`
	MonthlyPaymentCents  json.RawMessage `json:"monthlyPaymentCents"`
	DueDate              json.RawMessage `json:"dueDate"`
	Status               json.RawMessage `json:"status"`
	Notes                json.RawMessage `json:"notes"`
	Color                json.RawMessage `json:"color"`
	CreatedAt            json.RawMessage `json:"createdAt"`
}

type Store struct {
	dataDir  string
	dataFile string
	authFile string
	log      *Logger

	// Data state protected by mu; disk writes serialized by diskMu without
	// blocking concurrent reads.
	mu          sync.RWMutex
	diskMu      sync.Mutex
	state       State
	compactJSON []byte
	compactGzip []byte
	prettyJSON  []byte

	// Auth state protected by authMu; disk writes serialized by authDiskMu.
	authMu      sync.RWMutex
	authDiskMu  sync.Mutex
	auth        AuthData
	secretBytes []byte
	usersByID   map[string]int
	usersByName map[string]int
}

func NewStore(dataDir string, logger *Logger) *Store {
	return &Store{
		dataDir:  dataDir,
		dataFile: filepath.Join(dataDir, "data.json"),
		authFile: filepath.Join(dataDir, "auth.json"),
		log:      logger,
		state: State{
			Version:       1,
			Settings:      Settings{Currency: "USD"},
			Cards:         []Card{},
			Subscriptions: []Subscription{},
			QuickLinks:    []QuickLink{},
			StudentLoans:  []StudentLoan{},
		},
		auth: AuthData{
			Users: []AuthUser{},
		},
		usersByID:   make(map[string]int),
		usersByName: make(map[string]int),
	}
}

func (s *Store) Load() error {
	if err := os.MkdirAll(s.dataDir, 0o755); err != nil {
		return fmt.Errorf("create data dir: %w", err)
	}
	if err := s.loadAuth(); err != nil {
		return err
	}
	return s.loadData()
}

func (s *Store) loadAuth() error {
	raw, err := os.ReadFile(s.authFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.log.Info("Auth file not found, initializing new auth store", "file", s.authFile)
		} else {
			s.log.Error("Failed to read auth file", "error", err.Error())
		}
		s.authMu.Lock()
		s.auth = AuthData{Secret: randomHex(32), Users: []AuthUser{}}
		s.rebuildAuthIndexLocked()
		s.authMu.Unlock()
		return s.persistAuth()
	}

	var parsed AuthData
	if err := json.Unmarshal(raw, &parsed); err != nil {
		s.log.Error("Failed to read auth file", "error", err.Error())
		s.authMu.Lock()
		s.auth = AuthData{Secret: randomHex(32), Users: []AuthUser{}}
		s.rebuildAuthIndexLocked()
		s.authMu.Unlock()
		return s.persistAuth()
	}

	if len(parsed.Secret) < 32 {
		parsed.Secret = randomHex(32)
	}
	if parsed.Users == nil {
		parsed.Users = []AuthUser{}
	}

	s.authMu.Lock()
	s.auth = parsed
	s.rebuildAuthIndexLocked()
	s.authMu.Unlock()
	return nil
}

func (s *Store) rebuildAuthIndexLocked() {
	s.secretBytes = []byte(s.auth.Secret)
	s.usersByID = make(map[string]int, len(s.auth.Users))
	s.usersByName = make(map[string]int, len(s.auth.Users))
	for i, u := range s.auth.Users {
		s.usersByID[u.ID] = i
		s.usersByName[strings.ToLower(u.Username)] = i
	}
}

func (s *Store) loadData() error {
	raw, err := os.ReadFile(s.dataFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.log.Info("Data file not found, initializing new data store", "file", s.dataFile)
		} else {
			s.log.Error("Failed to read data file", "error", err.Error())
		}
		s.mu.Lock()
		s.state = State{
			Version:       1,
			Settings:      Settings{Currency: "USD"},
			Cards:         []Card{},
			Subscriptions: []Subscription{},
			QuickLinks:    []QuickLink{},
			StudentLoans:  []StudentLoan{},
		}
		s.rebuildStateCacheLocked()
		s.mu.Unlock()
		return s.persistData()
	}

	var parsed State
	if err := json.Unmarshal(raw, &parsed); err != nil {
		s.log.Error("Failed to read data file", "error", err.Error())
		s.mu.Lock()
		s.state = State{
			Version:       1,
			Settings:      Settings{Currency: "USD"},
			Cards:         []Card{},
			Subscriptions: []Subscription{},
			QuickLinks:    []QuickLink{},
			StudentLoans:  []StudentLoan{},
		}
		s.rebuildStateCacheLocked()
		s.mu.Unlock()
		return s.persistData()
	}

	currency := "USD"
	if isCurrency(parsed.Settings.Currency) {
		currency = parsed.Settings.Currency
	}
	if parsed.Cards == nil {
		parsed.Cards = []Card{}
	}
	if parsed.Subscriptions == nil {
		parsed.Subscriptions = []Subscription{}
	}
	if parsed.QuickLinks == nil {
		parsed.QuickLinks = []QuickLink{}
	}
	if parsed.StudentLoans == nil {
		parsed.StudentLoans = []StudentLoan{}
	}

	s.mu.Lock()
	s.state = State{
		Version:       1,
		Settings:      Settings{Currency: currency},
		Cards:         parsed.Cards,
		Subscriptions: parsed.Subscriptions,
		QuickLinks:    parsed.QuickLinks,
		StudentLoans:  parsed.StudentLoans,
	}
	s.rebuildStateCacheLocked()
	s.mu.Unlock()
	return nil
}

func (s *Store) rebuildStateCacheLocked() {
	compact, err := json.Marshal(s.state)
	if err == nil {
		s.compactJSON = compact
		if len(compact) >= 256 {
			if gz := gzipBytes(compact, gzip.DefaultCompression); len(gz) > 0 && len(gz) < len(compact) {
				s.compactGzip = gz
			} else {
				s.compactGzip = nil
			}
		} else {
			s.compactGzip = nil
		}
	}
	if pretty, err := json.MarshalIndent(s.state, "", "  "); err == nil {
		s.prettyJSON = pretty
	}
}

func (s *Store) persistData() error {
	s.diskMu.Lock()
	defer s.diskMu.Unlock()

	s.mu.RLock()
	payload := s.prettyJSON
	s.mu.RUnlock()

	if err := atomicWriteFile(s.dataFile, payload, 0o644); err != nil {
		s.log.Error("Failed to write data file", "error", err.Error())
		return err
	}
	return nil
}

func (s *Store) persistAuth() error {
	s.authDiskMu.Lock()
	defer s.authDiskMu.Unlock()

	s.authMu.RLock()
	payload, err := json.MarshalIndent(s.auth, "", "  ")
	s.authMu.RUnlock()
	if err != nil {
		s.log.Error("Failed to marshal auth data", "error", err.Error())
		return err
	}

	if err := atomicWriteFile(s.authFile, payload, 0o600); err != nil {
		s.log.Error("Failed to write auth file", "error", err.Error())
		return err
	}
	return nil
}

// WaitPendingWrites blocks until any in-progress disk writes have completed.
func (s *Store) WaitPendingWrites() {
	s.diskMu.Lock()
	s.diskMu.Unlock()
	s.authDiskMu.Lock()
	s.authDiskMu.Unlock()
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) StatePayload() (compact, gz []byte) {
	s.mu.RLock()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.RUnlock()
	return compact, gz
}

func (s *Store) ExportPayload() (pretty []byte, cards, subs, links, loans int) {
	s.mu.RLock()
	pretty = s.prettyJSON
	cards = len(s.state.Cards)
	subs = len(s.state.Subscriptions)
	links = len(s.state.QuickLinks)
	loans = len(s.state.StudentLoans)
	s.mu.RUnlock()
	return pretty, cards, subs, links, loans
}

func (s *Store) Stats() (cards, subs, links, loans, users int, currency string) {
	s.mu.RLock()
	cards = len(s.state.Cards)
	subs = len(s.state.Subscriptions)
	links = len(s.state.QuickLinks)
	loans = len(s.state.StudentLoans)
	currency = s.state.Settings.Currency
	s.mu.RUnlock()

	s.authMu.RLock()
	users = len(s.auth.Users)
	s.authMu.RUnlock()
	return
}

/* ------------------------------------------------------------------ */
/* auth operations                                                     */
/* ------------------------------------------------------------------ */

func (s *Store) SecretBytes() []byte {
	s.authMu.RLock()
	b := s.secretBytes
	s.authMu.RUnlock()
	return b
}

func (s *Store) HasUsers() bool {
	s.authMu.RLock()
	has := len(s.auth.Users) > 0
	s.authMu.RUnlock()
	return has
}

func (s *Store) LookupUserByID(id string) *SessionUser {
	s.authMu.RLock()
	idx, ok := s.usersByID[id]
	var out *SessionUser
	if ok {
		u := s.auth.Users[idx]
		out = &SessionUser{ID: u.ID, Username: u.Username}
	}
	s.authMu.RUnlock()
	return out
}

func (s *Store) RegisterUser(username, password string) (SessionUser, error) {
	username = trimRunes(username, 80)
	if utf8.RuneCountInString(username) < 2 {
		return SessionUser{}, httpErr(400, "Enter an email or username (at least 2 characters)")
	}
	if len(password) < 6 {
		return SessionUser{}, httpErr(400, "Password must be at least 6 characters")
	}
	if len(password) > 128 {
		return SessionUser{}, httpErr(400, "Password is too long")
	}

	lower := strings.ToLower(username)

	// Fast check before spending CPU on scrypt.
	s.authMu.RLock()
	_, exists := s.usersByName[lower]
	s.authMu.RUnlock()
	if exists {
		return SessionUser{}, httpErr(409, "An account with that email or username already exists")
	}

	salt := randomHex(16)
	hash, err := hashPassword(password, salt)
	if err != nil {
		return SessionUser{}, err
	}

	user := AuthUser{
		ID:        uid(),
		Username:  username,
		Salt:      salt,
		Hash:      hash,
		CreatedAt: nowISO(),
	}

	s.authMu.Lock()
	if _, dup := s.usersByName[lower]; dup {
		s.authMu.Unlock()
		return SessionUser{}, httpErr(409, "An account with that email or username already exists")
	}
	idx := len(s.auth.Users)
	s.auth.Users = append(s.auth.Users, user)
	s.usersByID[user.ID] = idx
	s.usersByName[lower] = idx
	s.authMu.Unlock()

	_ = s.persistAuth()
	return SessionUser{ID: user.ID, Username: user.Username}, nil
}

func (s *Store) AuthenticateUser(username, password string) (SessionUser, bool) {
	username = trimRunes(username, 80)
	lower := strings.ToLower(username)

	s.authMu.RLock()
	idx, ok := s.usersByName[lower]
	var user AuthUser
	if ok {
		user = s.auth.Users[idx]
	}
	s.authMu.RUnlock()

	if !ok || !verifyPassword(password, user) {
		return SessionUser{}, false
	}
	return SessionUser{ID: user.ID, Username: user.Username}, true
}

func hashPassword(password, salt string) (string, error) {
	dk, err := scryptKey([]byte(password), []byte(salt), scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(dk), nil
}

func verifyPassword(password string, user AuthUser) bool {
	dk, err := scryptKey([]byte(password), []byte(user.Salt), scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return false
	}
	expected, err := hex.DecodeString(user.Hash)
	if err != nil || len(dk) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare(dk, expected) == 1
}

/* ------------------------------------------------------------------ */
/* state mutations                                                     */
/* ------------------------------------------------------------------ */

func (s *Store) UpdateSettings(currency string) (compact, gz []byte, finalCurrency string) {
	s.mu.Lock()
	if isCurrency(currency) {
		s.state.Settings.Currency = currency
	}
	finalCurrency = s.state.Settings.Currency
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return compact, gz, finalCurrency
}

func (s *Store) CreateSubscription(in subInput) (sub Subscription, compact, gz []byte, err error) {
	s.mu.Lock()
	sub, err = normalizeSub(in, nil, false, s.state.Cards)
	if err != nil {
		s.mu.Unlock()
		return Subscription{}, nil, nil, err
	}
	s.state.Subscriptions = append(s.state.Subscriptions, sub)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return sub, compact, gz, nil
}

func (s *Store) UpdateSubscription(id string, in subInput) (sub Subscription, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.Subscriptions {
		if s.state.Subscriptions[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return Subscription{}, nil, nil, httpErr(404, "Subscription not found")
	}
	existing := s.state.Subscriptions[idx]
	sub, err = normalizeSub(in, &existing, false, s.state.Cards)
	if err != nil {
		s.mu.Unlock()
		return Subscription{}, nil, nil, err
	}
	s.state.Subscriptions[idx] = sub
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return sub, compact, gz, nil
}

func (s *Store) DeleteSubscription(id string) (removed Subscription, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.Subscriptions {
		if s.state.Subscriptions[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return Subscription{}, nil, nil, httpErr(404, "Subscription not found")
	}
	removed = s.state.Subscriptions[idx]
	s.state.Subscriptions = append(s.state.Subscriptions[:idx], s.state.Subscriptions[idx+1:]...)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return removed, compact, gz, nil
}

func (s *Store) CreateCard(in cardInput) (card Card, compact, gz []byte, err error) {
	card, err = normalizeCard(in, nil, false)
	if err != nil {
		return Card{}, nil, nil, err
	}
	s.mu.Lock()
	s.state.Cards = append(s.state.Cards, card)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return card, compact, gz, nil
}

func (s *Store) UpdateCard(id string, in cardInput) (card Card, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.Cards {
		if s.state.Cards[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return Card{}, nil, nil, httpErr(404, "Card not found")
	}
	existing := s.state.Cards[idx]
	card, err = normalizeCard(in, &existing, false)
	if err != nil {
		s.mu.Unlock()
		return Card{}, nil, nil, err
	}
	s.state.Cards[idx] = card
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return card, compact, gz, nil
}

func (s *Store) DeleteCard(id string) (removed Card, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.Cards {
		if s.state.Cards[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return Card{}, nil, nil, httpErr(404, "Card not found")
	}
	removed = s.state.Cards[idx]
	s.state.Cards = append(s.state.Cards[:idx], s.state.Cards[idx+1:]...)
	for i := range s.state.Subscriptions {
		if s.state.Subscriptions[i].CardID != nil && *s.state.Subscriptions[i].CardID == id {
			s.state.Subscriptions[i].CardID = nil
		}
	}
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return removed, compact, gz, nil
}

func (s *Store) CreateQuickLink(in quickLinkInput) (link QuickLink, compact, gz []byte, err error) {
	link, err = normalizeQuickLink(in, nil, false)
	if err != nil {
		return QuickLink{}, nil, nil, err
	}
	s.mu.Lock()
	s.state.QuickLinks = append(s.state.QuickLinks, link)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return link, compact, gz, nil
}

func (s *Store) UpdateQuickLink(id string, in quickLinkInput) (link QuickLink, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.QuickLinks {
		if s.state.QuickLinks[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return QuickLink{}, nil, nil, httpErr(404, "Quick link not found")
	}
	existing := s.state.QuickLinks[idx]
	link, err = normalizeQuickLink(in, &existing, false)
	if err != nil {
		s.mu.Unlock()
		return QuickLink{}, nil, nil, err
	}
	s.state.QuickLinks[idx] = link
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return link, compact, gz, nil
}

func (s *Store) DeleteQuickLink(id string) (removed QuickLink, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.QuickLinks {
		if s.state.QuickLinks[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return QuickLink{}, nil, nil, httpErr(404, "Quick link not found")
	}
	removed = s.state.QuickLinks[idx]
	s.state.QuickLinks = append(s.state.QuickLinks[:idx], s.state.QuickLinks[idx+1:]...)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return removed, compact, gz, nil
}

func (s *Store) CreateStudentLoan(in studentLoanInput) (loan StudentLoan, compact, gz []byte, err error) {
	loan, err = normalizeStudentLoan(in, nil, false)
	if err != nil {
		return StudentLoan{}, nil, nil, err
	}
	s.mu.Lock()
	s.state.StudentLoans = append(s.state.StudentLoans, loan)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return loan, compact, gz, nil
}

func (s *Store) UpdateStudentLoan(id string, in studentLoanInput) (loan StudentLoan, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.StudentLoans {
		if s.state.StudentLoans[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return StudentLoan{}, nil, nil, httpErr(404, "Student loan not found")
	}
	existing := s.state.StudentLoans[idx]
	loan, err = normalizeStudentLoan(in, &existing, false)
	if err != nil {
		s.mu.Unlock()
		return StudentLoan{}, nil, nil, err
	}
	s.state.StudentLoans[idx] = loan
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return loan, compact, gz, nil
}

func (s *Store) DeleteStudentLoan(id string) (removed StudentLoan, compact, gz []byte, err error) {
	s.mu.Lock()
	idx := -1
	for i := range s.state.StudentLoans {
		if s.state.StudentLoans[i].ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		s.mu.Unlock()
		return StudentLoan{}, nil, nil, httpErr(404, "Student loan not found")
	}
	removed = s.state.StudentLoans[idx]
	s.state.StudentLoans = append(s.state.StudentLoans[:idx], s.state.StudentLoans[idx+1:]...)
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return removed, compact, gz, nil
}

type importEnvelope struct {
	State         json.RawMessage `json:"state"`
	Settings      json.RawMessage `json:"settings"`
	Cards         json.RawMessage `json:"cards"`
	Subscriptions json.RawMessage `json:"subscriptions"`
	QuickLinks    json.RawMessage `json:"quickLinks"`
	StudentLoans  json.RawMessage `json:"studentLoans"`
}

type importBody struct {
	Settings      *Settings          `json:"settings"`
	Cards         []cardInput        `json:"cards"`
	Subscriptions []subInput         `json:"subscriptions"`
	QuickLinks    []quickLinkInput   `json:"quickLinks"`
	StudentLoans  []studentLoanInput `json:"studentLoans"`
}

func (s *Store) ImportState(raw []byte) (compact, gz []byte, currency string, cardCount, subCount, linkCount, loanCount int, err error) {
	var env importEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, nil, "", 0, 0, 0, 0, httpErr(400, "Invalid JSON body")
	}

	target := raw
	if len(bytes.TrimSpace(env.State)) > 0 && string(bytes.TrimSpace(env.State)) != "null" {
		target = env.State
	}

	var incoming importBody
	if err := json.Unmarshal(target, &incoming); err != nil || incoming.Cards == nil || incoming.Subscriptions == nil {
		return nil, nil, "", 0, 0, 0, 0, httpErr(400, "Invalid backup file")
	}

	cards := make([]Card, 0, len(incoming.Cards))
	cardIDs := make(map[string]struct{}, len(incoming.Cards))
	for _, item := range incoming.Cards {
		card, normErr := normalizeCard(item, nil, true)
		if normErr != nil {
			continue
		}
		if _, dup := cardIDs[card.ID]; dup {
			card.ID = uid()
		}
		cardIDs[card.ID] = struct{}{}
		cards = append(cards, card)
	}

	subs := make([]Subscription, 0, len(incoming.Subscriptions))
	subIDs := make(map[string]struct{}, len(incoming.Subscriptions))
	for _, item := range incoming.Subscriptions {
		sub, normErr := normalizeSub(item, nil, true, cards)
		if normErr != nil {
			continue
		}
		if _, dup := subIDs[sub.ID]; dup {
			sub.ID = uid()
		}
		subIDs[sub.ID] = struct{}{}
		subs = append(subs, sub)
	}

	links := make([]QuickLink, 0, len(incoming.QuickLinks))
	linkIDs := make(map[string]struct{}, len(incoming.QuickLinks))
	for _, item := range incoming.QuickLinks {
		link, normErr := normalizeQuickLink(item, nil, true)
		if normErr != nil {
			continue
		}
		if _, dup := linkIDs[link.ID]; dup {
			link.ID = uid()
		}
		linkIDs[link.ID] = struct{}{}
		links = append(links, link)
	}

	loans := make([]StudentLoan, 0, len(incoming.StudentLoans))
	loanIDs := make(map[string]struct{}, len(incoming.StudentLoans))
	for _, item := range incoming.StudentLoans {
		loan, normErr := normalizeStudentLoan(item, nil, true)
		if normErr != nil {
			continue
		}
		if _, dup := loanIDs[loan.ID]; dup {
			loan.ID = uid()
		}
		loanIDs[loan.ID] = struct{}{}
		loans = append(loans, loan)
	}

	s.mu.Lock()
	currency = s.state.Settings.Currency
	if currency == "" {
		currency = "USD"
	}
	if incoming.Settings != nil && isCurrency(incoming.Settings.Currency) {
		currency = incoming.Settings.Currency
	}

	s.state = State{
		Version:       1,
		Settings:      Settings{Currency: currency},
		Cards:         cards,
		Subscriptions: subs,
		QuickLinks:    links,
		StudentLoans:  loans,
	}
	s.rebuildStateCacheLocked()
	compact, gz = s.compactJSON, s.compactGzip
	s.mu.Unlock()

	_ = s.persistData()
	return compact, gz, currency, len(cards), len(subs), len(links), len(loans), nil
}

/* ------------------------------------------------------------------ */
/* validation & normalization                                          */
/* ------------------------------------------------------------------ */

func normalizeCard(in cardInput, existing *Card, keepID bool) (Card, error) {
	name := trimRunes(rawString(in.Name), 40)
	if name == "" {
		return Card{}, httpErr(400, "Card name is required")
	}

	rawLast4 := trimRunes(rawString(in.Last4), 12)
	var digits strings.Builder
	for i := 0; i < len(rawLast4); i++ {
		if rawLast4[i] >= '0' && rawLast4[i] <= '9' {
			digits.WriteByte(rawLast4[i])
		}
	}
	last4 := digits.String()
	if len(last4) > 4 {
		last4 = last4[len(last4)-4:]
	}

	color := rawString(in.Color)
	if !isHexColor(color) {
		color = defaultCardColor
	}

	issuer := trimRunes(rawString(in.Issuer), 40)

	id := ""
	if existing != nil && existing.ID != "" {
		id = existing.ID
	} else if keepID {
		id = trimRunes(rawString(in.ID), 64)
	}
	if id == "" {
		id = uid()
	}

	return Card{
		ID:     id,
		Name:   name,
		Last4:  last4,
		Color:  color,
		Issuer: issuer,
	}, nil
}

func normalizeSub(in subInput, existing *Subscription, keepID bool, cards []Card) (Subscription, error) {
	name := trimRunes(rawString(in.Name), 80)
	if name == "" {
		return Subscription{}, httpErr(400, "Subscription name is required")
	}

	priceCents := normalizePriceCents(in.PriceCents)

	cycle := "monthly"
	if rawString(in.Cycle) == "yearly" {
		cycle = "yearly"
	}

	var nextRenewal *string
	if nr := rawString(in.NextRenewal); isISODate(nr) {
		nextRenewal = &nr
	}

	var cardID *string
	if cid := rawString(in.CardID); cid != "" {
		for i := range cards {
			if cards[i].ID == cid {
				c := cid
				cardID = &c
				break
			}
		}
	}

	id := ""
	if existing != nil && existing.ID != "" {
		id = existing.ID
	} else if keepID {
		id = trimRunes(rawString(in.ID), 64)
	}
	if id == "" {
		id = uid()
	}

	active := true
	if rawBool, ok := rawStrictBool(in.Active); ok && !rawBool {
		active = false
	}

	color := rawString(in.Color)
	if !isHexColor(color) {
		color = defaultColor
	}

	createdAt := ""
	if existing != nil && existing.CreatedAt != "" {
		createdAt = existing.CreatedAt
	} else if keepID {
		createdAt = trimRunes(rawString(in.CreatedAt), 64)
	}
	if createdAt == "" {
		createdAt = nowISO()
	}

	return Subscription{
		ID:          id,
		Name:        name,
		PriceCents:  priceCents,
		Cycle:       cycle,
		NextRenewal: nextRenewal,
		CardID:      cardID,
		Category:    trimRunes(rawString(in.Category), 40),
		Notes:       trimRunes(rawString(in.Notes), 1000),
		Color:       color,
		Active:      active,
		CreatedAt:   createdAt,
	}, nil
}

func normalizeQuickLink(in quickLinkInput, existing *QuickLink, keepID bool) (QuickLink, error) {
	name := trimRunes(rawString(in.Name), 60)
	if name == "" {
		return QuickLink{}, httpErr(400, "Link name is required")
	}

	rawURL := trimRunes(rawString(in.URL), 500)
	if rawURL == "" {
		return QuickLink{}, httpErr(400, "Link URL is required")
	}
	if !hasURLScheme(rawURL) {
		rawURL = "https://" + rawURL
	}

	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" || strings.ContainsAny(parsed.Host, " \t\r\n") {
		return QuickLink{}, httpErr(400, "Enter a valid URL (e.g. chase.com)")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return QuickLink{}, httpErr(400, "Only http and https URLs are allowed")
	}
	parsed.Scheme = scheme
	if parsed.Path == "" {
		parsed.Path = "/"
	}

	id := ""
	if existing != nil && existing.ID != "" {
		id = existing.ID
	} else if keepID {
		id = trimRunes(rawString(in.ID), 64)
	}
	if id == "" {
		id = uid()
	}

	createdAt := ""
	if existing != nil && existing.CreatedAt != "" {
		createdAt = existing.CreatedAt
	} else if keepID {
		createdAt = trimRunes(rawString(in.CreatedAt), 64)
	}
	if createdAt == "" {
		createdAt = nowISO()
	}

	return QuickLink{
		ID:        id,
		Name:      name,
		URL:       parsed.String(),
		CreatedAt: createdAt,
	}, nil
}

func normalizeStudentLoan(in studentLoanInput, existing *StudentLoan, keepID bool) (StudentLoan, error) {
	name := trimRunes(rawString(in.Name), 80)
	if name == "" {
		return StudentLoan{}, httpErr(400, "Loan name is required")
	}

	servicer := trimRunes(rawString(in.Servicer), 60)

	loanType := "unsubsidized"
	if strings.EqualFold(strings.TrimSpace(rawString(in.LoanType)), "subsidized") {
		loanType = "subsidized"
	}

	balanceCents := normalizePriceCents(in.BalanceCents)
	originalBalanceCents := normalizePriceCents(in.OriginalBalanceCents)
	interestRate := normalizeInterestRate(in.InterestRate)
	monthlyPaymentCents := normalizePriceCents(in.MonthlyPaymentCents)

	var dueDate *string
	if dd := rawString(in.DueDate); isISODate(dd) {
		dueDate = &dd
	}

	status := normalizeLoanStatus(rawString(in.Status))

	id := ""
	if existing != nil && existing.ID != "" {
		id = existing.ID
	} else if keepID {
		id = trimRunes(rawString(in.ID), 64)
	}
	if id == "" {
		id = uid()
	}

	color := rawString(in.Color)
	if !isHexColor(color) {
		if loanType == "subsidized" {
			color = "#34d399"
		} else {
			color = defaultColor
		}
	}

	createdAt := ""
	if existing != nil && existing.CreatedAt != "" {
		createdAt = existing.CreatedAt
	} else if keepID {
		createdAt = trimRunes(rawString(in.CreatedAt), 64)
	}
	if createdAt == "" {
		createdAt = nowISO()
	}

	return StudentLoan{
		ID:                   id,
		Name:                 name,
		Servicer:             servicer,
		LoanType:             loanType,
		BalanceCents:         balanceCents,
		OriginalBalanceCents: originalBalanceCents,
		InterestRate:         interestRate,
		MonthlyPaymentCents:  monthlyPaymentCents,
		DueDate:              dueDate,
		Status:               status,
		Notes:                trimRunes(rawString(in.Notes), 1000),
		Color:                color,
		CreatedAt:            createdAt,
	}, nil
}

func normalizeInterestRate(raw json.RawMessage) float64 {
	if len(raw) == 0 {
		return 0
	}
	var f float64
	if err := json.Unmarshal(raw, &f); err != nil {
		var s string
		if err2 := json.Unmarshal(raw, &s); err2 != nil {
			return 0
		}
		parsed, err3 := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if err3 != nil {
			return 0
		}
		f = parsed
	}
	if math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0
	}
	if f > 100 {
		return 100
	}
	return math.Round(f*1000) / 1000
}

func normalizeLoanStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "in_school", "grace", "deferment", "forbearance", "paid_off", "repayment":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "repayment"
	}
}

func rawString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return ""
	}
	return s
}

func rawStrictBool(raw json.RawMessage) (bool, bool) {
	if len(raw) == 0 {
		return false, false
	}
	var b bool
	if err := json.Unmarshal(raw, &b); err != nil {
		return false, false
	}
	return b, true
}

func normalizePriceCents(raw json.RawMessage) int {
	if len(raw) == 0 {
		return 0
	}
	var f float64
	if err := json.Unmarshal(raw, &f); err != nil {
		var s string
		if err2 := json.Unmarshal(raw, &s); err2 != nil {
			return 0
		}
		parsed, err3 := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if err3 != nil {
			return 0
		}
		f = parsed
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	rounded := math.Round(f)
	if rounded < 0 {
		return 0
	}
	if rounded > 1_000_000_000 {
		return 1_000_000_000
	}
	return int(rounded)
}

func trimRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || len(s) <= max {
		return s
	}
	n := 0
	for i := range s {
		if n == max {
			return s[:i]
		}
		n++
	}
	return s
}

func isHexColor(s string) bool {
	if len(s) != 7 || s[0] != '#' {
		return false
	}
	for i := 1; i < 7; i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func isCurrency(s string) bool {
	return len(s) == 3 &&
		s[0] >= 'A' && s[0] <= 'Z' &&
		s[1] >= 'A' && s[1] <= 'Z' &&
		s[2] >= 'A' && s[2] <= 'Z'
}

func isISODate(s string) bool {
	if len(s) != 10 || s[4] != '-' || s[7] != '-' {
		return false
	}
	t, err := time.Parse("2006-01-02", s)
	if err != nil {
		return false
	}
	return t.Format("2006-01-02") == s
}

func hasURLScheme(s string) bool {
	idx := strings.Index(s, "://")
	if idx <= 0 {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return false
	}
	for i := 1; i < idx; i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '.' || c == '-') {
			return false
		}
	}
	return true
}

func randomHex(numBytes int) string {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Sprintf("crypto/rand failed: %v", err))
	}
	return hex.EncodeToString(b)
}

func uid() string {
	return randomHex(8)
}

func nowISO() string {
	return time.Now().UTC().Format(isoTimestampFmt)
}

func gzipBytes(data []byte, level int) []byte {
	var buf bytes.Buffer
	w, err := gzip.NewWriterLevel(&buf, level)
	if err != nil {
		return nil
	}
	if _, err := w.Write(data); err != nil {
		return nil
	}
	if err := w.Close(); err != nil {
		return nil
	}
	return buf.Bytes()
}
