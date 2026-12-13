package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestCatReadsOneVersionAcrossPages(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var query struct {
			Op, Path, ExpectedVersion string
			Offset                    int
		}
		if err := json.NewDecoder(r.Body).Decode(&query); err != nil ||
			r.URL.Path != "/fs/query" || query.Op != "read" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		switch {
		case query.Offset == 0 && query.ExpectedVersion == "":
			io.WriteString(w, `{"text":"正文\ud83d","nextOffset":3,"contentVersion":"v1","resourceVersion":"r8"}`)
		case query.Offset == 3 && query.ExpectedVersion == "v1":
			if query.Path == "/changed" {
				http.Error(w, "version changed", http.StatusConflict)
				return
			}
			io.WriteString(w, `{"text":"\ude00\n\"quoted\"","nextOffset":null,"contentVersion":"v1","resourceVersion":"r8"}`)
		default:
			http.Error(w, "unexpected continuation", http.StatusBadRequest)
		}
	}))
	defer server.Close()
	address, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("AIDE_HOME", t.TempDir())
	t.Setenv("AIDE_BASE_URL", "")
	t.Setenv("AIDE_PORT", address.Port())
	t.Setenv("AIDE_FS_TOKEN", "fixture")
	var out bytes.Buffer
	if err := run([]string{"fs", "cat", "/note"}, nil, &out); err != nil || out.String() != "正文😀\n\"quoted\"" {
		t.Fatalf("complete content %q, error %v", out.String(), err)
	}
	out.Reset()
	if err := run([]string{"fs", "cat", "/changed"}, nil, &out); err == nil || !strings.Contains(err.Error(), "HTTP 409") || out.Len() != 0 {
		t.Fatalf("changed content %q, error %v", out.String(), err)
	}
}

func TestSummarySectionsUseUTF16Boundaries(t *testing.T) {
	var details fsDetails
	err := json.Unmarshal([]byte(`{"name":"Release","parts":[
        {"name":"Scope","updatedAt":"2026-01-01","start":0,"end":3},
        {"name":"Evidence","updatedAt":"2026-01-02","start":5,"end":6}
    ]}`), &details)
	if err != nil {
		t.Fatal(err)
	}
	got := details.withContext("A😀\n\nB")
	if got != "# Release\n\n## Scope · 2026-01-01\n\nA😀\n\n## Evidence · 2026-01-02\n\nB\n" {
		t.Fatalf("section boundaries: %q", got)
	}
}
