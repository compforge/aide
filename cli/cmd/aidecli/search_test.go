package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSearchLimitCountsMatchesAcrossEmptyPages(t *testing.T) {
	for _, op := range []string{"find", "rg"} {
		for _, limit := range []int{0, 1, 2} {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var q struct {
					Limit int
					After string
				}
				if err := json.NewDecoder(r.Body).Decode(&q); err != nil {
					t.Error(err)
					return
				}
				want := 100
				if limit > 0 {
					want = limit
					if q.After == "last" {
						want--
					}
				}
				if q.Limit != want {
					t.Errorf("query %+v, want %d", q, want)
				}
				switch q.After {
				case "":
					io.WriteString(w, `{"items":[],"scanned":1024,"next":"filtered"}`)
				case "filtered":
					io.WriteString(w, `{"items":[{"path":"first"}],"scanned":235,"next":"last"}`)
				case "last":
					io.WriteString(w, `{"items":[{"path":"second"}],"scanned":2,"next":null}`)
				default:
					http.Error(w, "cursor", 400)
				}
			}))
			client := apiClient{origin: server.URL, httpClient: server.Client()}
			var out, hints bytes.Buffer
			err := client.search(&out, &hints, op, map[string]any{"op": op}, limit, false)
			server.Close()
			if err != nil || hints.Len() != 0 || !bytes.Contains(out.Bytes(), []byte("first")) || bytes.Contains(out.Bytes(), []byte("second")) != (limit != 1) {
				t.Fatalf("%s limit %d: %q %q %v", op, limit, out.String(), hints.String(), err)
			}
		}
	}
}

func TestRejectLegacyFilters(t *testing.T) {
	for _, args := range [][]string{{"--kind", "Topic"}, {"--type", "Topic"}, {"--limit", "0"}} {
		if _, _, err := parseQuery("find", args); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}
