package localmodels

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestDownloadSourcePreferenceSurvivesRedetectAndRejectsSymlinks(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	regionPath := RegionFile(state)
	got, err := SetDownloadSourcePreference(nil, regionPath, "cn")
	if err != nil {
		t.Fatal(err)
	}
	if got.Preference != "cn" || got.Method != "user" || got.EnvForced || got.EffectiveRegion != "cn" {
		t.Fatalf("set state = %+v", got)
	}
	raw, err := os.ReadFile(regionPath)
	if err != nil {
		t.Fatal(err)
	}
	var saved map[string]any
	if err := json.Unmarshal(raw, &saved); err != nil || saved["method"] != "user" || saved["region"] != "cn" {
		t.Fatalf("region file = %s (%v)", raw, err)
	}
	again, err := RedetectDownloadSource(nil, regionPath)
	if err != nil || again.Method != "user" {
		t.Fatalf("redetect user = %+v %v", again, err)
	}
	cleared, err := SetDownloadSourcePreference(nil, regionPath, "auto")
	if err != nil || cleared.Preference != "auto" || cleared.EffectiveRegion != "" {
		t.Fatalf("auto = %+v %v", cleared, err)
	}
	if _, err := os.Stat(regionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("auto left region.json: %v", err)
	}
	outside := filepath.Join(root, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"schema":"simplex.region/v1","region":"global","resolved_at":"2026-01-01T00:00:00Z","method":"user"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, regionPath); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if got := ReadDownloadSourceState(nil, regionPath, time.Now().UTC()); got.EffectiveRegion != "" || got.Preference != "auto" {
		t.Fatalf("symlink state = %+v", got)
	}
	if _, err := SetDownloadSourcePreference(map[string]string{"SIMPLEX_REGION": "global"}, regionPath, "cn"); !errors.Is(err, ErrDownloadSourceEnvForced) {
		t.Fatalf("env forced err = %v", err)
	}
}

func TestReadDownloadSourceStateUsesTheValidatedProbeRegion(t *testing.T) {
	root := t.TempDir()
	regionPath := filepath.Join(root, "region.json")
	resolved := time.Now().UTC().Format(time.RFC3339Nano)
	raw := `{"schema":"simplex.region/v1","region":"cn","resolved_at":"` + resolved + `","method":"probe"}`
	if err := os.WriteFile(regionPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	got := ReadDownloadSourceState(nil, regionPath, time.Now().UTC())
	if got.Preference != "auto" || got.EffectiveRegion != "cn" || got.Method != "probe" {
		t.Fatalf("probe state = %+v", got)
	}
}

func TestSetDownloadSourcePreferenceRewritesALooseRegionFile(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(state, 0o755); err != nil {
		t.Fatal(err)
	}
	regionPath := RegionFile(state)
	raw := []byte("{\"schema\":\"simplex.region/v1\",\"region\":\"global\",\"resolved_at\":\"2026-01-01T00:00:00Z\",\"method\":\"probe\"}\n")
	if err := os.WriteFile(regionPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := SetDownloadSourcePreference(nil, regionPath, "cn")
	if err != nil {
		t.Fatal(err)
	}
	if got.Preference != "cn" || got.Method != "user" || got.EffectiveRegion != "cn" {
		t.Fatalf("rewritten state = %+v", got)
	}
	info, err := os.Stat(regionPath)
	if err != nil {
		t.Fatal(err)
	}
	// Windows reports a synthetic mode; the DACL check lives in privatefs.
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("permissions = %o", info.Mode().Perm())
	}
}

func TestNetworkFingerprintMatchesLocalmodelsParity(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{
			name: "empty",
			env:  nil,
			want: "direct",
		},
		{
			name: "unrelated_and_blank",
			env: map[string]string{
				"PATH":                      "/usr/bin",
				"HTTPS_PROXY":               "   ",
				"FTP_PROXY":                 "http://127.0.0.1:2121",
				"LINGER_SYSTEM_HTTPS_PROXY": "http://127.0.0.1:7890",
			},
			want: "direct",
		},
		{
			name: "single_https_proxy",
			env: map[string]string{
				"HTTPS_PROXY": "http://127.0.0.1:7890",
			},
			want: "proxy:d8e2a98a915ac8d5",
		},
		{
			name: "trimmed_and_case_dedup",
			env: map[string]string{
				"https_proxy": " http://127.0.0.1:7890 ",
				"HTTPS_PROXY": "http://127.0.0.1:7890",
			},
			want: "proxy:d8e2a98a915ac8d5",
		},
		{
			name: "multi_proxy_sorted",
			env: map[string]string{
				"NO_PROXY":    "localhost,127.0.0.1",
				"HTTP_PROXY":  "http://127.0.0.1:7890",
				"HTTPS_PROXY": "http://127.0.0.1:7890",
				"all_proxy":   "socks5://127.0.0.1:7891",
			},
			want: "proxy:8d924ced2cd5e761",
		},
		{
			name: "distinct_case_values",
			env: map[string]string{
				"http_proxy": "http://127.0.0.1:8080",
				"HTTP_PROXY": "http://127.0.0.1:8081",
			},
			want: "proxy:54b33231b38a4716",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := networkFingerprint(tc.env); got != tc.want {
				t.Fatalf("networkFingerprint(%v) = %q, want %q", tc.env, got, tc.want)
			}
		})
	}
}

func TestReadDownloadSourceStateValidatesNetworkFingerprint(t *testing.T) {
	now := time.Now().UTC()
	resolved := now.Format(time.RFC3339Nano)
	proxyEnv := map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890"}
	proxyFP := networkFingerprint(proxyEnv)

	write := func(t *testing.T, payload map[string]any) string {
		t.Helper()
		path := filepath.Join(t.TempDir(), "region.json")
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}

	t.Run("probe matching fingerprint is reused and mismatched is invalidated", func(t *testing.T) {
		path := write(t, map[string]any{
			"schema":              regionSchema,
			"region":              "cn",
			"resolved_at":         resolved,
			"method":              "probe",
			"network_fingerprint": "direct",
		})
		if got := ReadDownloadSourceState(nil, path, now); got.EffectiveRegion != "cn" || got.Method != "probe" {
			t.Fatalf("direct probe state = %+v, want cn/probe", got)
		}
		if got := ReadDownloadSourceState(proxyEnv, path, now); got.EffectiveRegion != "" || got.Method != "" || got.Preference != "auto" {
			t.Fatalf("mismatched proxy probe state = %+v, want empty effective region", got)
		}
	})

	t.Run("fallback validates fingerprint symmetrically", func(t *testing.T) {
		path := write(t, map[string]any{
			"schema":              regionSchema,
			"region":              "cn",
			"resolved_at":         resolved,
			"method":              "fallback",
			"network_fingerprint": proxyFP,
		})
		if got := ReadDownloadSourceState(proxyEnv, path, now); got.EffectiveRegion != "cn" || got.Method != "fallback" {
			t.Fatalf("matching proxy fallback state = %+v, want cn/fallback", got)
		}
		if got := ReadDownloadSourceState(nil, path, now); got.EffectiveRegion != "" || got.Method != "" {
			t.Fatalf("mismatched direct fallback state = %+v, want empty effective region", got)
		}
	})

	t.Run("legacy file without network_fingerprint stays valid", func(t *testing.T) {
		path := write(t, map[string]any{
			"schema":      regionSchema,
			"region":      "cn",
			"resolved_at": resolved,
			"method":      "probe",
		})
		if got := ReadDownloadSourceState(proxyEnv, path, now); got.EffectiveRegion != "cn" || got.Method != "probe" {
			t.Fatalf("legacy probe state = %+v, want cn/probe", got)
		}
	})

	t.Run("user preference and env override are never invalidated by fingerprint mismatch", func(t *testing.T) {
		path := write(t, map[string]any{
			"schema":              regionSchema,
			"region":              "cn",
			"resolved_at":         now.Add(-48 * time.Hour).Format(time.RFC3339Nano),
			"method":              "user",
			"network_fingerprint": "direct",
		})
		if got := ReadDownloadSourceState(proxyEnv, path, now); got.EffectiveRegion != "cn" || got.Preference != "cn" || got.Method != "user" {
			t.Fatalf("user state under proxy = %+v, want cn/user", got)
		}
		envForced := map[string]string{"SIMPLEX_REGION": "global", "HTTPS_PROXY": "http://127.0.0.1:7890"}
		if got := ReadDownloadSourceState(envForced, path, now); got.EffectiveRegion != "global" || !got.EnvForced || got.Method != "env" {
			t.Fatalf("env forced state under proxy = %+v, want global/env", got)
		}
	})
}
