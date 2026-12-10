package main

import (
	"bytes"
	"errors"
	"flag"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func TestQueryArguments(t *testing.T) {
	for _, tc := range []struct {
		op   string
		args []string
		want map[string]any
	}{
		{"ls", nil, map[string]any{"op": "ls", "path": "/"}},
		{"ls", []string{"/topics"}, map[string]any{"op": "ls", "path": "/topics"}},
		{"tree", nil, map[string]any{"op": "tree"}},
		{"rg", []string{"--depth", "2", "--", "--after", "/topics"}, map[string]any{"op": "rg", "query": "--after", "path": "/topics", "depth": 2}},
		{"find", []string{"--name", "*决定*", "/topics", "--entry-type=file"}, map[string]any{"op": "find", "path": "/topics", "name": "*决定*", "entryType": "file"}},
		{"read", []string{"--offset", "0", "/topics/a", "--expected-version", "v2"}, map[string]any{"op": "read", "path": "/topics/a", "offset": 0, "expectedVersion": "v2"}},
	} {
		got, _, err := parseQuery(tc.op, tc.args)
		if err != nil || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s %v: got %v, %v; want %v", tc.op, tc.args, got, err, tc.want)
		}
	}
	if _, _, err := parseQuery("rg", []string{"--help"}); !errors.Is(err, flag.ErrHelp) {
		t.Fatalf("help: %v", err)
	}
}

func TestClientRejectsRedirect(t *testing.T) {
	t.Setenv("AIDE_HOME", t.TempDir())
	t.Setenv("AIDE_BASE_URL", "")
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("unexpected request to redirect target")
	}))
	defer destination.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	endpoint, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("AIDE_PORT", endpoint.Port())
	t.Setenv("AIDE_FS_TOKEN", "test-token")
	var stdout bytes.Buffer
	err = run([]string{"fs", "ls"}, nil, &stdout)
	if err == nil || !strings.Contains(err.Error(), "HTTP 307") || stdout.Len() != 0 {
		t.Fatalf("redirect: stdout=%q err=%v", stdout.String(), err)
	}
}
