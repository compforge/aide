package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTextSearchBudget(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var query struct {
			After string
			Limit int
		}
		if err := json.NewDecoder(r.Body).Decode(&query); err != nil || query.Limit != 2 {
			http.Error(w, "unexpected search budget", http.StatusBadRequest)
			return
		}
		if query.After == "" {
			io.WriteString(w, `{"items":[],"scanned":2,"next":"filtered"}`)
			return
		}
		if query.After != "filtered" {
			http.Error(w, "unexpected cursor", http.StatusBadRequest)
			return
		}
		io.WriteString(w, `{"items":[{"path":"/topics/Example/README.md","excerpt":"evidence"}],"scanned":1,"next":null}`)
	}))
	defer server.Close()
	client := apiClient{origin: server.URL, httpClient: server.Client()}
	var out, hints bytes.Buffer
	err := client.search(&out, &hints, "rg", map[string]any{"op": "rg", "limit": 2}, 4)
	if err != nil || out.String() != "/topics/Example/README.md: evidence\n" || hints.Len() != 0 {
		t.Fatalf("complete search: stdout=%q stderr=%q error=%v", out.String(), hints.String(), err)
	}
	out.Reset()
	hints.Reset()
	err = client.search(&out, &hints, "rg", map[string]any{"op": "rg"}, 2)
	if err != nil || out.Len() != 0 || hints.String() != "Search incomplete after scanning 2 entries. Increase --scan-limit or narrow the path.\n" {
		t.Fatalf("bounded search: stdout=%q stderr=%q error=%v", out.String(), hints.String(), err)
	}
}
