package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSearchPageSize(t *testing.T) {
	for _, limit := range []int{0, 20} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var query struct{ Limit int }
			want := limit
			if want == 0 {
				want = 100
			}
			if err := json.NewDecoder(r.Body).Decode(&query); err != nil || query.Limit != want {
				t.Errorf("page size = %d, want %d, error %v", query.Limit, want, err)
			}
			io.WriteString(w, `{"items":[],"next":null}`)
		}))
		defer server.Close()
		client := apiClient{origin: server.URL, httpClient: server.Client()}
		query := map[string]any{"op": "find"}
		if limit != 0 {
			query["limit"] = limit
		}
		if err := client.search(io.Discard, io.Discard, "find", query, 200, false); err != nil {
			t.Fatal(err)
		}
	}
}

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
	err := client.search(&out, &hints, "rg", map[string]any{"op": "rg", "limit": 2}, 4, false)
	if err != nil || out.String() != "/topics/Example/README.md: evidence\n" || hints.Len() != 0 {
		t.Fatalf("complete search: stdout=%q stderr=%q error=%v", out.String(), hints.String(), err)
	}
	out.Reset()
	hints.Reset()
	err = client.search(&out, &hints, "rg", map[string]any{"op": "rg"}, 2, false)
	if err != nil || out.Len() != 0 || hints.String() != "No matches in 2 scanned entries. Search incomplete.\nUse --depth 1 for direct children or increase --scan-limit.\n" {
		t.Fatalf("bounded search: stdout=%q stderr=%q error=%v", out.String(), hints.String(), err)
	}
}
