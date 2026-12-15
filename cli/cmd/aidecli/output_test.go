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
	"time"
)

func TestTextPages(t *testing.T) {
	for _, tc := range []struct{ op, response, stdout, stderr string }{
		{"ls", `{"items":[{"segment":"a%2Fb","entryType":"directory"},{"segment":"README.md","entryType":"file"}],"next":"cursor"}`, "a%2Fb/\nREADME.md\n", ""},
		{"tree", `{"items":[{"segment":"/","entryType":"directory","depth":0},{"segment":"topics","entryType":"directory","depth":1}],"next":"opaque"}`, "/\n  topics/\n", ""},
		{"find", `{"items":[{"path":"/topics/a b"}]}`, "/topics/a b\n", ""},
		{"rg", `{"items":[],"next":"cursor"}`, "", ""},
		{"rg", `{"items":[{"path":"/topics/note","excerpt":"first\nsecond"}]}`, "/topics/note: first second\n", ""},
		{"stat", `{"segment":"topics","entryType":"directory","kind":"Directory","uid":"123"}`, "Name: topics\nType: directory\nKind: Directory\nUID: 123\n", ""},
		{"stat", `{"segment":"release","entryType":"directory","kind":"Topic","parent":{"reason":"Tracks delivery","since":"2026-02-03T09:00:00Z"}}`, "Name: release\nType: directory\nKind: Topic\nParent reason: Tracks delivery\nParent since: 2026-02-03T09:00:00Z\n", ""},
		{"read", `{"text":"  original\ntext","contentVersion":"v2","resourceVersion":"r8","nextOffset":8000}`, "  original\ntext", "Continue with --offset 8000 --expected-version 'v2'\n"},
		{"read", `{"text":"","resourceVersion":"r8","nextOffset":8000}`, "", "Continue with --offset 8000 --expected-version 'r8'\n"},
	} {
		t.Run(tc.op, func(t *testing.T) {
			var out, hints bytes.Buffer
			var page fsPage
			if err := json.Unmarshal([]byte(tc.response), &page); err != nil {
				t.Fatal(err)
			}
			if err := page.writeText(&out, &hints, tc.op, false); err != nil {
				t.Fatal(err)
			}
			if out.String() != tc.stdout || hints.String() != tc.stderr {
				t.Fatalf("stdout=%q stderr=%q", out.String(), hints.String())
			}
		})
	}
}

func TestJSONIsLocalAndDoubleDashKeepsLiteralSearch(t *testing.T) {
	q, options, err := parseQuery("rg", []string{"--json", "--", "--json", "/topics"})
	if err != nil || !options.asJSON || q["query"] != "--json" || q["json"] != nil {
		t.Fatalf("query=%v json=%t err=%v", q, options.asJSON, err)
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
	if err := list("--limit", "1", "--after", "broken"); err != nil || out.String() != "first.txt\n" {
		t.Fatalf("bounded listing followed an unnecessary cursor: %q, %v", out.String(), err)
	}
	if err := list("--limit", "2"); err != nil || out.String() != "first/\nlast.txt\n" {
		t.Fatalf("bounded listing across filtered page: %q, %v", out.String(), err)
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

func TestTreePages(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Op, After string
			Limit     int
		}
		if err := json.NewDecoder(r.Body).Decode(&q); err != nil || q.Op != "tree" {
			http.Error(w, "unexpected tree request", http.StatusBadRequest)
			return
		}
		switch q.After {
		case "":
			io.WriteString(w, `{"items":[{"segment":"root","entryType":"directory","depth":0}],"next":"empty"}`)
		case "empty":
			io.WriteString(w, `{"items":[],"next":"child"}`)
		case "child":
			io.WriteString(w, `{"items":[{"segment":"child","depth":1}],"next":"leaf"}`)
		case "leaf":
			io.WriteString(w, `{"items":[{"segment":"leaf","depth":2}]}`)
		default:
			http.Error(w, "unexpected cursor", http.StatusBadRequest)
		}
	}))
	defer server.Close()
	addr, _ := url.Parse(server.URL)
	t.Setenv("AIDE_HOME", t.TempDir())
	t.Setenv("AIDE_BASE_URL", "")
	t.Setenv("AIDE_PORT", addr.Port())
	t.Setenv("AIDE_FS_TOKEN", "test")
	for _, tc := range []struct {
		args []string
		want string
	}{
		{nil, "root/\n  child\n    leaf\n"},
		{[]string{"--limit", "2"}, "root/\n  child\n"},
		{[]string{"--limit", "101"}, "root/\n  child\n    leaf\n"},
	} {
		var out bytes.Buffer
		if err := run(append([]string{"fs", "tree"}, tc.args...), nil, &out); err != nil || out.String() != tc.want {
			t.Fatalf("tree %v: %q, %v", tc.args, out.String(), err)
		}
	}
	var out bytes.Buffer
	if err := run([]string{"fs", "tree", "--json", "--limit", "1"}, nil, &out); err != nil {
		t.Fatal(err)
	}
	var page fsPage
	if err := json.Unmarshal(out.Bytes(), &page); err != nil || page.Next != "empty" || len(page.Items) != 1 {
		t.Fatalf("expected one JSON page, got %s", out.String())
	}
}

func TestLongListingShowsUIDOnlyForAmbiguousNames(t *testing.T) {
	var page fsPage
	raw := `{"items":[
	  {"segment":"Unique","entryType":"directory","kind":"Person","uid":"unique-uid"},
	  {"segment":"Shared;resource-a;Person;aide.dev%2Fv1","entryType":"directory","kind":"Person","uid":"first-uid"},
	  {"segment":"Shared;resource-b;Person;aide.dev%2Fv1","entryType":"directory","kind":"Person","uid":"second-uid"}
	]}`
	if err := json.Unmarshal([]byte(raw), &page); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := page.writeText(&out, io.Discard, "ls", true); err != nil {
		t.Fatal(err)
	}
	want := "directory Person     -                 Unique/\ndirectory Person     -                 Shared/ [uid=first-uid]\ndirectory Person     -                 Shared/ [uid=second-uid]\n"
	if out.String() != want {
		t.Fatalf("long listing %q, want %q", out.String(), want)
	}
}

func TestListingSeparatesPreviewFromCopyableLink(t *testing.T) {
	page := fsPage{Items: []fsEntry{
		{EntryType: "symlink", Target: &fsLink{Kind: "Note"}, Segment: "review%2Fplan@12345678",
			TargetPath: "/topics/Release/notes/review%2Fplan", Details: &fsDetails{Preview: "First line\n next line"}},
		{EntryType: "file", Kind: "Note", Segment: "done", Name: "done", Details: &fsDetails{Preview: "done"}},
	}}
	var out bytes.Buffer
	if err := page.writeText(&out, io.Discard, "ls", true); err != nil {
		t.Fatal(err)
	}
	want := "symlink   Note       -                 review%2Fplan@12345678 -> /topics/Release/notes/review%2Fplan\n" +
		"    First line next line\nfile      Note       -                 done\n"
	if out.String() != want {
		t.Fatalf("long listing %q, want %q", out.String(), want)
	}
}

func TestListingUsesNodeTimeAndFallsBackToLegacyDetails(t *testing.T) {
	now := time.Date(2026, time.May, 12, 9, 17, 0, 0, time.Local)
	entry := fsEntry{Segment: "notes", EntryType: "directory", UpdatedAt: now.UTC().Format(time.RFC3339),
		Details: &fsDetails{UpdatedAt: now.Add(time.Hour).UTC().Format(time.RFC3339)}}
	for _, want := range []string{"2026-05-12 09:17", "2026-05-12 10:17"} {
		var out strings.Builder
		entry.writeListing(&out, entry.label())
		if !strings.Contains(out.String(), want+"  notes/") {
			t.Fatalf("missing local time %s in %q", want, out.String())
		}
		entry.UpdatedAt = ""
	}
}
