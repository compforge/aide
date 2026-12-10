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
	const input = `{"producer":"test","id":"1","text":"你好"}`
	wantAuthorization := ""
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || r.URL.Path != "/inputs" || r.Header.Get("Authorization") != wantAuthorization || string(body) != input {
			t.Error("unexpected input request")
		}
		io.WriteString(w, `{"inputId":"test-1","at":"now"}`)
	}))
	defer server.Close()
	u, _ := url.Parse(server.URL)
	t.Setenv("AIDE_PORT", u.Port())
	t.Setenv("AIDE_FS_TOKEN", "only-for-fs")
	var out bytes.Buffer
	args := []string{"input", "submit", "--stdin"}
	if err := run(args, strings.NewReader(input), &out); err != nil || !strings.Contains(out.String(), "test-1") {
		t.Fatalf("receipt %q, err %v", out.String(), err)
	}
	wantAuthorization = "Bearer only-for-fs"
	if err := run(append(args, "--authenticated"), strings.NewReader(input), &out); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"", "[]", "{} {}", strings.Repeat(" ", 128<<10) + "{}"} {
		if err := run(args, strings.NewReader(invalid), &out); err == nil {
			t.Fatal("invalid input accepted")
		}
	}
}
