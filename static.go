package main

import (
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

//go:embed all:public
var embeddedPublic embed.FS

var mimeTypes = map[string]string{
	".html":        "text/html; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".svg":         "image/svg+xml",
	".png":         "image/png",
	".ico":         "image/x-icon",
	".webmanifest": "application/manifest+json",
}

type staticAsset struct {
	body        []byte
	gzipBody    []byte
	contentType string
	etag        string
	lenStr      string
	gzipLenStr  string
	noStore     bool
}

type StaticHandler struct {
	diskDir string
	assets  map[string]*staticAsset
}

func NewStaticHandler(diskDir string) (*StaticHandler, error) {
	if diskDir != "" {
		abs, err := filepath.Abs(diskDir)
		if err != nil {
			return nil, err
		}
		return &StaticHandler{diskDir: abs}, nil
	}

	assets := make(map[string]*staticAsset, 16)
	err := fs.WalkDir(embeddedPublic, "public", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel := strings.TrimPrefix(p, "public/")
		body, err := embeddedPublic.ReadFile(p)
		if err != nil {
			return err
		}
		assets[rel] = buildStaticAsset(rel, body)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &StaticHandler{assets: assets}, nil
}

func buildStaticAsset(rel string, body []byte) *staticAsset {
	ext := strings.ToLower(path.Ext(rel))
	ct := mimeTypes[ext]
	if ct == "" {
		ct = "application/octet-stream"
	}
	noStore := ext == ".html" || ext == ".js" || ext == ".css" || ext == ".webmanifest"
	compressible := ext == ".html" || ext == ".js" || ext == ".css" || ext == ".svg" || ext == ".json" || ext == ".webmanifest"

	var gz []byte
	if compressible && len(body) >= 256 {
		if compressed := gzipBytes(body, gzip.BestCompression); len(compressed) > 0 && len(compressed) < len(body) {
			gz = compressed
		}
	}

	sum := sha256.Sum256(body)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`

	a := &staticAsset{
		body:        body,
		gzipBody:    gz,
		contentType: ct,
		etag:        etag,
		lenStr:      strconv.Itoa(len(body)),
		noStore:     noStore,
	}
	if len(gz) > 0 {
		a.gzipLenStr = strconv.Itoa(len(gz))
	}
	return a
}

func (sh *StaticHandler) Serve(w http.ResponseWriter, r *http.Request, pathname string) error {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return httpErr(http.StatusMethodNotAllowed, "Method not allowed")
	}

	rel := "index.html"
	if pathname == "/student-loans" || pathname == "/student-loans/" {
		rel = "student-loans.html"
	} else if pathname != "/" && pathname != "/login" {
		rel = strings.TrimLeft(pathname, "/")
		if strings.HasSuffix(rel, "/") {
			rel += "index.html"
		}
	}

	// Reject any path traversal attempt before cleaning.
	for _, seg := range strings.Split(rel, "/") {
		if seg == ".." {
			return httpErr(http.StatusForbidden, "Forbidden")
		}
	}
	cleaned := path.Clean("/" + rel)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "..") {
		return httpErr(http.StatusForbidden, "Forbidden")
	}

	if sh.diskDir != "" {
		return sh.serveFromDisk(w, r, cleaned)
	}

	asset, ok := sh.assets[cleaned]
	if !ok {
		return httpErr(http.StatusNotFound, "Not found")
	}

	writeStaticAsset(w, r, asset)
	return nil
}

func (sh *StaticHandler) serveFromDisk(w http.ResponseWriter, r *http.Request, rel string) error {
	fullPath := filepath.Join(sh.diskDir, filepath.FromSlash(rel))
	if !strings.HasPrefix(fullPath, sh.diskDir+string(filepath.Separator)) {
		return httpErr(http.StatusForbidden, "Forbidden")
	}
	data, err := os.ReadFile(fullPath)
	if err != nil {
		return httpErr(http.StatusNotFound, "Not found")
	}
	asset := buildStaticAsset(rel, data)
	writeStaticAsset(w, r, asset)
	return nil
}

func writeStaticAsset(w http.ResponseWriter, r *http.Request, a *staticAsset) {
	h := w.Header()
	h.Set("Content-Type", a.contentType)
	if a.noStore {
		h.Set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
		h.Set("Pragma", "no-cache")
		h.Set("Expires", "0")
	} else {
		h.Set("Cache-Control", "public, max-age=86400")
		h.Set("ETag", a.etag)
		if match := r.Header.Get("If-None-Match"); match == a.etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}

	if len(a.gzipBody) > 0 {
		h.Set("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			h.Set("Content-Encoding", "gzip")
			h.Set("Content-Length", a.gzipLenStr)
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(a.gzipBody)
			}
			return
		}
	}

	h.Set("Content-Length", a.lenStr)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(a.body)
	}
}

func acceptsGzip(r *http.Request) bool {
	return strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")
}
