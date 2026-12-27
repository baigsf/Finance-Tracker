package main

import (
	"context"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func main() {
	healthcheck := flag.Bool("healthcheck", false, "run HTTP healthcheck against local server and exit")
	flag.Parse()

	port := envOr("PORT", "8090")

	if *healthcheck {
		os.Exit(runHealthcheck(port))
	}

	host := envOr("HOST", "0.0.0.0")
	publicURL := strings.TrimRight(strings.TrimSpace(os.Getenv("PUBLIC_URL")), "/")
	basicUser := os.Getenv("BASIC_AUTH_USER")
	basicPass := os.Getenv("BASIC_AUTH_PASS")
	publicDir := strings.TrimSpace(os.Getenv("PUBLIC_DIR"))

	dataDirRaw := os.Getenv("DATA_DIR")
	if dataDirRaw == "" {
		dataDirRaw = "data"
	}
	dataDir, err := filepath.Abs(dataDirRaw)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[ERROR] Invalid DATA_DIR: %v\n", err)
		os.Exit(1)
	}

	logger := NewLogger(envOr("LOG_LEVEL", "info"), os.Getenv("LOG_HEALTH") == "true")

	assetMode := "embedded"
	if publicDir != "" {
		assetMode = publicDir
	}
	logger.Info("Starting Finance Tracker",
		"go", runtime.Version(),
		"dataDir", dataDir,
		"assets", assetMode,
	)

	store := NewStore(dataDir, logger)
	if err := store.Load(); err != nil {
		logger.Error("Failed to initialize data store", "error", err.Error())
		os.Exit(1)
	}

	cards, subs, links, loans, users, currency := store.Stats()
	logger.Info("Loaded data store",
		"cards", cards,
		"subscriptions", subs,
		"quickLinks", links,
		"studentLoans", loans,
		"users", users,
		"currency", currency,
	)

	staticHandler, err := NewStaticHandler(publicDir)
	if err != nil {
		logger.Error("Failed to load static assets", "error", err.Error())
		os.Exit(1)
	}

	handler := NewServer(store, staticHandler, logger, basicUser, basicPass)

	addr := net.JoinHostPort(host, port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		logger.Error("Failed to bind server", "addr", addr, "error", err.Error())
		os.Exit(1)
	}

	displayHost := host
	if host == "0.0.0.0" || host == "" || host == "::" {
		displayHost = getLocalIP()
	}
	localURL := fmt.Sprintf("http://%s:%s", displayHost, port)
	basicAuthState := "disabled"
	if basicUser != "" {
		basicAuthState = "enabled"
	}

	listenMeta := []any{"url", localURL}
	if publicURL != "" {
		listenMeta = []any{"url", publicURL, "container", localURL}
	}
	listenMeta = append(listenMeta, "basicAuth", basicAuthState, "logLevel", logger.levelName)
	logger.Info("Server listening", listenMeta...)

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
		close(errCh)
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	select {
	case err := <-errCh:
		if err != nil {
			logger.Error("Server error", "error", err.Error())
			os.Exit(1)
		}
	case sig := <-sigCh:
		logger.Info("Shutting down", "signal", sig.String())
		ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		defer cancel()

		if err := srv.Shutdown(ctx); err != nil {
			logger.Warn("Graceful shutdown timed out, forcing exit", "error", err.Error())
			_ = srv.Close()
			store.WaitPendingWrites()
			os.Exit(1)
		}
		store.WaitPendingWrites()
		logger.Info("Shutdown complete")
	}
}

func runHealthcheck(port string) int {
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Get("http://127.0.0.1:" + port + "/api/health")
	if err != nil {
		return 1
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getLocalIP() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "127.0.0.1"
	}
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() {
			continue
		}
		if ip4 := ipNet.IP.To4(); ip4 != nil {
			return ip4.String()
		}
	}
	return "127.0.0.1"
}
