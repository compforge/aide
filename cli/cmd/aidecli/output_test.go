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

func TestTextPages(t *testing.T) {
	for _, tc := range []struct{ op, response, stdout, stderr string }{
		{"ls", `{"items":[{"segment":"a%2Fb","entryType":"directory"},{"segment":"README.md","entryType":"file"}],"next":"cursor"}`, "a%2Fb/\nREADME.md\n", ""},
		{"tree", `{"items":[{"segment":"/","entryType":"directory","depth":0},{"segment":"topics","entryType":"directory","depth":1}]}`, "/\n  topics/\n", ""},
		{"find", `{"items":[{"path":"/topics/a b"}]}`, "/topics/a b\n", ""},
		{"rg", `{"items":[],"next":"cursor"}`, "", "Continue with --after cursor\n"},
		{"rg", `{"items":[{"path":"/topics/note","excerpt":"first\nsecond"}]}`, "/topics/note: first second\n", ""},
		{"stat", `{"segment":"topics","entryType":"directory","kind":"Directory","uid":"123"}`, "Name: topics\nType: directory\nKind: Directory\nUID: 123\n", ""},
		{"read", `{"text":"  original\ntext","contentVersion":"v2","resourceVersion":"r8","nextOffset":8000}`, "  original\ntext", "Continue with --offset 8000 --expected-version 'v2'\n"},
		{"read", `{"text":"","resourceVersion":"r8","nextOffset":8000}`, "", "Continue with --offset 8000 --expected-version 'r8'\n"},
	} {
		t.Run(tc.op, func(t *testing.T) {
			var out, hints bytes.Buffer
			var page fsPage
			if err := json.Unmarshal([]byte(tc.response), &page); err != nil {
				t.Fatal(err)
			}
			if err := page.writeText(&out, &hints, tc.op); err != nil {
				t.Fatal(err)
			}
			if out.String() != tc.stdout || hints.String() != tc.stderr {
				t.Fatalf("stdout=%q stderr=%q", out.String(), hints.String())
			}
		})
	}
}

func TestJSONIsLocalAndDoubleDashKeepsLiteralSearch(t *testing.T) {
	q, asJSON, err := parseQuery("rg", []string{"--json", "--", "--json", "/topics"})
	if err != nil || !asJSON || q["query"] != "--json" || q["json"] != nil {
		t.Fatalf("query=%v json=%t err=%v", q, asJSON, err)
	}
}

func TestListDirectoryPages(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct{ Op, Path, After string }
		if err := json.NewDecoder(r.Body).Decode(&q); err != nil || q.Op != "ls" || q.Path != "/example" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		switch q.After {
		case "":
			io.WriteString(w, `{"items":[{"segment":"first","entryType":"directory"}],"next":"filtered"}`)
		case "filtered":
			io.WriteString(w, `{"items":[],"next":"last"}`)
		case "last":
			io.WriteString(w, `{"items":[{"segment":"last.txt","entryType":"file"}],"next":null}`)
		case "broken":
			io.WriteString(w, `{"items":[{"segment":"first.txt","entryType":"file"}],"next":"expired"}`)
		default:
			http.Error(w, "expired cursor", http.StatusBadRequest)
		}
	}))
	defer server.Close()
	addr, _ := url.Parse(server.URL)
	t.Setenv("AIDE_HOME", t.TempDir())
	t.Setenv("AIDE_BASE_URL", "")
	t.Setenv("AIDE_PORT", addr.Port())
	t.Setenv("AIDE_FS_TOKEN", "fixture")
	var out bytes.Buffer
	list := func(flags ...string) error {
		out.Reset()
		return run(append([]string{"fs", "ls", "/example"}, flags...), nil, &out)
	}
	if err := list(); err != nil || out.String() != "first/\nlast.txt\n" {
		t.Fatalf("full listing %q, error %v", out.String(), err)
	}
	if err := list("--after", "filtered"); err != nil || out.String() != "last.txt\n" {
		t.Fatalf("resumed listing %q, error %v", out.String(), err)
	}
	if err := list("--json"); err != nil {
		t.Fatal(err)
	}
	var page fsPage
	if err := json.Unmarshal(out.Bytes(), &page); err != nil || page.Next != "filtered" || len(page.Items) != 1 {
		t.Fatalf("JSON page %q, error %v", out.String(), err)
	}
	if err := list("--after", "broken"); err == nil || !strings.Contains(err.Error(), "HTTP 400") || out.String() != "first.txt\n" {
		t.Fatalf("partial listing %q, error %v", out.String(), err)
	}
}
