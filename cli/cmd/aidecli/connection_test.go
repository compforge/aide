package main

import (
	"bytes"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHTTPSProxyConnection(t *testing.T) {
	t.Setenv("AIDE_HOME", t.TempDir())
	received := make(chan string, 2)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Error("missing proxy authorization")
		}
		received <- r.URL.Path
		w.Write([]byte(`{}`))
	}))
	defer server.Close()
	t.Setenv("AIDE_BASE_URL", server.URL+"/")
	t.Setenv("AIDE_PORT", "irrelevant-with-base-url")
	t.Setenv("AIDE_FS_TOKEN", "fixture-token")
	t.Setenv("AIDE_CA_FILE", "")
	var out bytes.Buffer
	if err := run([]string{"fs", "ls"}, nil, &out); err == nil {
		t.Fatal("untrusted certificate was accepted")
	}
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AIDE_CA_FILE", ca)
	if err := run([]string{"fs", "ls"}, nil, &out); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"input", "submit", "--stdin"}, strings.NewReader(`{"id":"1","sender":"dsh","receiver":"me","text":"example"}`), &out); err != nil {
		t.Fatal(err)
	}
	if fs, input := <-received, <-received; fs != "/fs/query" || input != "/inputs" {
		t.Fatalf("unexpected routes: %q, %q", fs, input)
	}

	t.Setenv("AIDE_FS_TOKEN", "")
	if err := run([]string{"input", "submit", "--stdin"}, strings.NewReader("{}"), &out); err == nil || !strings.Contains(err.Error(), "AIDE_FS_TOKEN") {
		t.Fatalf("unexpected result for unauthenticated remote Input: %v", err)
	}
}

func TestRejectInvalidHTTPSOrigin(t *testing.T) {
	t.Setenv("AIDE_HOME", t.TempDir())
	for _, origin := range []string{"http://example.com", "https://example.com/subpath", "https://user:pass@example.com", "https://example.com?q=1"} {
		t.Setenv("AIDE_BASE_URL", origin)
		if _, _, _, err := connection(); err == nil || !strings.Contains(err.Error(), "HTTPS origin") {
			t.Errorf("unexpected validation result for %s: %v", origin, err)
		}
	}
}
