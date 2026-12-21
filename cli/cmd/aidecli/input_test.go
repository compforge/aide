package main

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestSubmitInput(t *testing.T) {
	t.Setenv("AIDE_HOME", t.TempDir())
	t.Setenv("AIDE_BASE_URL", "")
	const input = `{"sender":"me","receiver":"codex","id":"1","text":"你好"}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || r.URL.Path != "/inputs" || r.Header.Get("Authorization") != "Bearer fixture-token" || string(body) != input {
			t.Error("unexpected input request")
		}
		io.WriteString(w, `{"inputId":"test-1","at":"now"}`)
	}))
	defer server.Close()
	u, _ := url.Parse(server.URL)
	t.Setenv("AIDE_PORT", u.Port())
	t.Setenv("AIDE_FS_TOKEN", "fixture-token")
	var out bytes.Buffer
	args := []string{"input", "submit", "--stdin"}
	if err := run(args, strings.NewReader(input), &out); err != nil || !strings.Contains(out.String(), "test-1") {
		t.Fatalf("receipt %q, err %v", out.String(), err)
	}
	for _, invalid := range []string{"", "[]", "{} {}", strings.Repeat(" ", 128<<10) + "{}"} {
		if err := run(args, strings.NewReader(invalid), &out); err == nil {
			t.Fatal("invalid input accepted")
		}
	}
	t.Setenv("AIDE_FS_TOKEN", "")
	if err := run(args, strings.NewReader(input), &out); err == nil || !strings.Contains(err.Error(), "AIDE_FS_TOKEN") {
		t.Fatalf("unexpected result for unauthenticated loopback Input: %v", err)
	}
}
