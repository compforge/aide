package main

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
)

func connection(path string) (origin, token string, transport http.RoundTripper, err error) {
	config, err := loadClientConfig()
	if err != nil {
		return "", "", nil, err
	}
	base := config.BaseURL
	if base == "" {
		port := config.Port
		if port == "" {
			port = "7433"
		}
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return "", "", nil, errors.New("AIDE_PORT must be 1..65535")
		}
		origin = fmt.Sprintf("http://127.0.0.1:%d", n)
	} else {
		parsed, err := url.Parse(base)
		if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil ||
			(parsed.Path != "" && parsed.Path != "/") || parsed.RawPath != "" ||
			parsed.ForceQuery || parsed.RawQuery != "" || parsed.Fragment != "" {
			return "", "", nil, errors.New("AIDE_BASE_URL must be an HTTPS origin without credentials, path, query or fragment")
		}
		origin = "https://" + parsed.Host
	}

	// @spec The HTTPS proxy authenticates both routes. Local Input keeps its
	// original loopback contract, including when the FS token is also set.
	// @link docs/channel/web.md#https-直连
	if base != "" || path == "/fs/query" {
		token = config.FSToken
		if token == "" {
			return "", "", nil, errors.New("set fsToken in cli.json or AIDE_FS_TOKEN to query FS or use the HTTPS proxy")
		}
	}
	if base != "" && config.CAFile != "" {
		transport, err = caTransport(config.CAFile)
		if err != nil {
			return "", "", nil, err
		}
	}
	return origin, token, transport, nil
}

func caTransport(path string) (*http.Transport, error) {
	pem, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read AIDE_CA_FILE: %w", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		return nil, errors.New("AIDE_CA_FILE contains no PEM certificates")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	return transport, nil
}
