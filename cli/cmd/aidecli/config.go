package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

type clientConfig struct {
	BaseURL string `json:"baseURL"`
	Port    string `json:"port"`
	FSToken string `json:"fsToken"`
	CAFile  string `json:"caFile"`
}

func loadClientConfig() (clientConfig, error) {
	dir := os.Getenv("AIDE_HOME")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return clientConfig{}, fmt.Errorf("locate aidecli configuration: %w", err)
		}
		dir = filepath.Join(home, ".aide")
	}

	config, err := readClientConfig(filepath.Join(dir, "cli.json"))
	if err != nil {
		return clientConfig{}, err
	}
	if config.CAFile != "" && !filepath.IsAbs(config.CAFile) {
		config.CAFile = filepath.Join(dir, config.CAFile)
	}

	// @spec Environment values override the file, including explicit empty
	// values that opt back into the default loopback transport.
	// @link docs/channel/web.md#本机-cli-配置
	for key, field := range map[string]*string{
		"AIDE_BASE_URL": &config.BaseURL,
		"AIDE_PORT":     &config.Port,
		"AIDE_FS_TOKEN": &config.FSToken,
		"AIDE_CA_FILE":  &config.CAFile,
	} {
		if value, ok := os.LookupEnv(key); ok {
			*field = value
		}
	}
	return config, nil
}

func readClientConfig(path string) (clientConfig, error) {
	var config clientConfig
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return config, nil
	}
	if err != nil {
		return config, fmt.Errorf("open aidecli configuration: %w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return config, fmt.Errorf("inspect aidecli configuration: %w", err)
	}
	if !info.Mode().IsRegular() {
		return config, fmt.Errorf("aidecli configuration %s must be a regular file", path)
	}
	body, err := io.ReadAll(file)
	if err != nil {
		return config, fmt.Errorf("read aidecli configuration: %w", err)
	}
	if err := json.Unmarshal(body, &config); err != nil {
		return clientConfig{}, fmt.Errorf("invalid JSON in aidecli configuration %s", path)
	}
	if config.FSToken != "" && info.Mode().Perm()&0077 != 0 {
		return clientConfig{}, fmt.Errorf("aidecli configuration %s contains a token and must be readable only by its owner", path)
	}
	return config, nil
}
