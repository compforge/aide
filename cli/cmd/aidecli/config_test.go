package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFileConfigAndEnvironment(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AIDE_HOME", dir)
	for _, key := range []string{"AIDE_BASE_URL", "AIDE_PORT", "AIDE_FS_TOKEN", "AIDE_CA_FILE"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "cli.json")
	if config, err := loadClientConfig(); err != nil || config != (clientConfig{}) {
		t.Fatalf("missing config: %+v, %v", config, err)
	}
	if err := os.WriteFile(path, []byte(`{"baseURL":"https://example.test:7443","port":"17433","fsToken":"fixture","caFile":"ca.pem"}`), 0600); err != nil {
		t.Fatal(err)
	}
	config, err := loadClientConfig()
	want := clientConfig{BaseURL: "https://example.test:7443", Port: "17433", FSToken: "fixture", CAFile: filepath.Join(dir, "ca.pem")}
	if err != nil || config != want {
		t.Fatalf("config: %+v, %v; want %+v", config, err, want)
	}
	t.Setenv("AIDE_BASE_URL", "")
	t.Setenv("AIDE_PORT", "7434")
	t.Setenv("AIDE_FS_TOKEN", "override")
	origin, token, _, err := connection("/fs/query")
	if err != nil || origin != "http://127.0.0.1:7434" || token != "override" {
		t.Fatalf("environment override failed: %q, %q, %v", origin, token, err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadClientConfig(); err == nil || !strings.Contains(err.Error(), "only by its owner") {
		t.Fatalf("insecure config: %v", err)
	}
}
