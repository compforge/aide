package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/spf13/pflag"
)

func parseQuery(op string, args []string) (map[string]any, fsOptions, error) {
	flags := pflag.NewFlagSet(op, pflag.ContinueOnError)
	var options fsOptions
	options.bind(op, flags)
	if err := flags.Parse(args); err != nil {
		return nil, options, err
	}
	query, err := options.query(op, flags, flags.Args())
	return query, options, err
}

func TestHelpFollowsCommandPath(t *testing.T) {
	for _, tc := range []struct {
		args         []string
		want, absent string
	}{
		{[]string{"fs", "tree", "-h"}, "aidecli fs tree [PATH]", "input submit"},
		{[]string{"fs", "tree", "--help"}, "--depth", "--scan-limit"},
		{[]string{"help", "fs", "tree"}, "/topics", "--authenticated"},
		{[]string{"fs", "find", "-h"}, "--after <next>", "sort-time"},
		{[]string{"fs", "rg", "-h"}, "until next is null", "sort-time"},
		{[]string{"fs", "-h"}, "ls -lt", "--authenticated"},
		{[]string{"fs", "-h"}, "Browse the Aide filesystem", "--authenticated"},
		{[]string{"input", "submit", "-h"}, "--stdin", "--depth"},
		{[]string{"version", "--help"}, "Print the aidecli version", "--depth"},
	} {
		var out bytes.Buffer
		err := run(tc.args, nil, &out)
		if err != nil || !strings.Contains(out.String(), tc.want) || strings.Contains(out.String(), tc.absent) {
			t.Errorf("%v: %q, error %v", tc.args, out.String(), err)
		}
	}
}

func TestUnknownSubcommandsReturnAnError(t *testing.T) {
	for _, args := range [][]string{{"typo"}, {"fs", "typo"}, {"input", "typo"}} {
		var out bytes.Buffer
		if err := run(args, nil, &out); err == nil {
			t.Errorf("accepted %v", args)
		}
	}
}

func TestQueryArguments(t *testing.T) {
	for _, tc := range []struct {
		op   string
		args []string
		want map[string]any
	}{
		{"ls", []string{"-lt", "--limit", "3"}, map[string]any{"op": "ls", "path": "/", "details": true, "sort": "updatedAt"}},
		{"ls", nil, map[string]any{"op": "ls", "path": "/"}},
		{"ls", []string{"/topics"}, map[string]any{"op": "ls", "path": "/topics"}},
		{"rg", []string{"decision", "-g", "README.md", "-g", "!notes"}, map[string]any{"op": "rg", "query": "decision", "glob": []string{"README.md", "!notes"}}},
		{"tree", nil, map[string]any{"op": "tree"}},
		{"rg", []string{"--depth", "2", "--", "--after", "/topics"}, map[string]any{"op": "rg", "query": "--after", "path": "/topics", "depth": 2}},
		{"find", []string{"--name", "*决定*", "/topics", "--type=f"}, map[string]any{"op": "find", "path": "/topics", "name": "*决定*", "entryType": "file"}},
		{"read", []string{"--offset", "0", "/topics/a", "--expected-version", "v2"}, map[string]any{"op": "read", "path": "/topics/a", "offset": 0, "expectedVersion": "v2"}},
	} {
		got, _, err := parseQuery(tc.op, tc.args)
		if err != nil || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s %v: got %v, %v; want %v", tc.op, tc.args, got, err, tc.want)
		}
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
