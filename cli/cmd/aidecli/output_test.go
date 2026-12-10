package main

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestTextPages(t *testing.T) {
	for _, tc := range []struct{ op, response, stdout, stderr string }{
		{"ls", `{"items":[{"segment":"a%2Fb","entryType":"directory"},{"segment":"README.md","entryType":"file"}],"next":"cursor"}`, "a%2Fb/\nREADME.md\n", "Continue with --after cursor\n"},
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
			if err := writeFS(&out, &hints, tc.op, json.RawMessage(tc.response)); err != nil {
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
