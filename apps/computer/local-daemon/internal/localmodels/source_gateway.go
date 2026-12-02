package localmodels

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/awaketime"
)

// gatewayHealthTimeout bounds loopback health checks against local inference
// servers.
const gatewayHealthTimeout = 2 * time.Second

// GatewayMode names the managed model source mode runtimeType reaches its
// model through, "local" or "byok", read from the saved source; it is empty
// when runtimeType reaches its vendor subscription directly. Only Pi uses a
// Daemon-managed source.
func (m *ModelSource) GatewayMode(runtimeType string) string {
	if m.stateDir == "" || runtimeType != "pi" {
		return ""
	}
	overlay := ReadOverlay(m.stateDir)
	if overlay == nil || (overlay.Mode != "local" && overlay.Mode != "byok") ||
		!GatewayRuntime(overlay.Environment, m.stateDir, runtimeType) {
		return ""
	}
	return overlay.Mode
}

func (m *ModelSource) awakeNow() time.Duration {
	if m.awakeClock != nil {
		return m.awakeClock()
	}
	return awaketime.Now()
}

func (m *ModelSource) checkGatewayHealth(ctx context.Context, healthURL string) bool {
	if m.healthCheck != nil {
		return m.healthCheck(ctx, healthURL)
	}
	return gatewayAnswers(ctx, healthURL)
}

// RecoverAfterWake checks direct-Pi BYOK state and any in-process custom-path
// loopback proxy after system wake. For a healthy loopback proxy it flushes
// idle upstream TCP connections that may have gone half-open across sleep.
// When a custom-path loopback proxy stopped answering /health, onUnhealthy is
// called before closing and rebinding the proxy so pre-wake BYOK Runs settle
// cleanly. Standard direct-Pi BYOK endpoints require no loopback proxy and
// perform only a local profile check.
func (m *ModelSource) RecoverAfterWake(ctx context.Context, onUnhealthy func()) error {
	if m.stateDir == "" || m.oneShot {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	overlay := ReadOverlay(m.stateDir)
	isByokMode := overlay != nil && overlay.Mode == "byok"
	isSubscription := overlay != nil && overlay.Mode == "subscription"
	creds, err := LoadByokCredentials(m.stateDir)
	if err != nil {
		if isByokMode {
			return err
		}
		return nil
	}
	if creds == nil {
		return nil
	}
	piBaseURL, piAPI, direct := DirectPiByokTarget(*creds)
	expectedModel := byokPiProviderID + "/" + creds.ModelID
	piDir := ManagedPiDir(m.stateDir)
	if direct {
		if isSubscription {
			return nil
		}
		if isByokMode &&
			!overlay.NeedsCleanup && overlay.Runtime == "pi" && overlay.GatewayURL == "" &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
			slog.Info("model_source.wake_check", "mode", "byok", "runtime_type", "pi", "transport", "direct", "outcome", "healthy")
			return nil
		}
		if !isByokMode && managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
			return nil
		}
		return m.EnsureGateway(ctx, "pi")
	}

	// Custom non-standard BYOK endpoint path backed by the in-process loopback proxy.
	m.mu.Lock()
	proxy := m.byokProxy
	m.mu.Unlock()
	if isSubscription && proxy == nil {
		return nil
	}
	if proxy != nil && proxy.Matches(*creds) {
		healthURL := loopbackHealthURL(proxy.GatewayURL(), false)
		if healthURL != "" && m.checkGatewayHealth(ctx, healthURL) {
			proxy.CloseIdleConnections()
			slog.Info("model_source.wake_check", "mode", "byok", "runtime_type", "pi", "transport", "path_proxy", "outcome", "healthy")
			return m.EnsureGatewayForModel(ctx, "pi", expectedModel)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		slog.Warn("model_source.wake_check", "mode", "byok", "runtime_type", "pi", "transport", "path_proxy", "outcome", "unhealthy")
		if onUnhealthy != nil {
			onUnhealthy()
		}
		var stale *byokPathProxy
		m.mu.Lock()
		if m.byokProxy == proxy {
			stale = m.byokProxy
			m.byokProxy = nil
		}
		m.mu.Unlock()
		stale.Close()
		return m.EnsureGatewayForModel(ctx, "pi", expectedModel)
	}

	if isByokMode && overlay.GatewayURL != "" {
		slog.Warn("model_source.wake_check", "mode", "byok", "runtime_type", "pi", "transport", "path_proxy", "outcome", "unhealthy")
		if onUnhealthy != nil {
			onUnhealthy()
		}
	}
	if isByokMode || !isSubscription {
		return m.EnsureGateway(ctx, "pi")
	}
	var stale *byokPathProxy
	m.mu.Lock()
	if m.byokProxy == proxy {
		stale = m.byokProxy
		m.byokProxy = nil
	}
	m.mu.Unlock()
	stale.Close()
	return nil
}

// ReconcileOnStartup scrubs legacy Bifrost-era CODEX_HOME/CLAUDE_CONFIG_DIR
// overrides and stale gateway URLs from model-source.json for both BYOK and
// local modes, migrates Pi into the unified pi-home profile, and binds the
// in-process path proxy when saved BYOK credentials use a non-standard custom
// path. Returns true when model-source.json changed.
func (m *ModelSource) ReconcileOnStartup(ctx context.Context) bool {
	if m.stateDir == "" || m.oneShot {
		return false
	}
	before := ReadOverlay(m.stateDir)
	if err := m.EnsureGateway(ctx, "pi"); err != nil {
		slog.Warn("model_source.startup_reconcile_failed", "error", err)
	}
	if before != nil && before.Mode == "local" && (before.NeedsCleanup || NormalizeLocalPiModel(before.RuntimeModel) != before.RuntimeModel) {
		m.mu.Lock()
		current := ReadOverlay(m.stateDir)
		if current != nil && current.Mode == "local" {
			normalizedModel := NormalizeLocalPiModel(current.RuntimeModel)
			if current.NeedsCleanup || normalizedModel != current.RuntimeModel {
				previousPaths := m.readExecutableRuntimePaths()
				if err := WriteModelSourceState(m.stateDir, storedModelSourceFile{
					Schema:       modelSourceSchema,
					Mode:         "local",
					Runtime:      "pi",
					RuntimeModel: normalizedModel,
					GatewayURL:   nil,
					Environment:  map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(m.stateDir)},
					RuntimePaths: previousPaths,
				}); err != nil {
					slog.Warn("model_source.startup_local_cleanup_failed", "error", err)
				}
			}
		}
		m.mu.Unlock()
	}
	after := ReadOverlay(m.stateDir)
	if before == nil || after == nil {
		return before != after
	}
	return before.NeedsCleanup != after.NeedsCleanup ||
		before.Runtime != after.Runtime ||
		before.RuntimeModel != after.RuntimeModel ||
		before.GatewayURL != after.GatewayURL ||
		before.Environment["PI_CODING_AGENT_DIR"] != after.Environment["PI_CODING_AGENT_DIR"]
}

// EnsureGateway ensures the saved BYOK provider is materialized inside Pi's
// unified managed profile and, when a custom non-standard endpoint path
// requires the in-process loopback path-rewriting proxy, ensures that proxy is
// running. It operates only on Pi and never affects external subscription
// Runtimes (Codex, Claude, Antigravity).
func (m *ModelSource) EnsureGateway(ctx context.Context, runtimeType string) error {
	return m.EnsureGatewayForModel(ctx, runtimeType, "")
}

// EnsureGatewayForModel behaves like EnsureGateway and additionally ensures an
// explicitly requested `localmodels-byok/*` model is materialized (with any
// custom-path loopback proxy running) even when the Computer's primary source
// mode is `subscription`, without changing `settings.json`'s default provider.
func (m *ModelSource) EnsureGatewayForModel(ctx context.Context, runtimeType, model string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if m.stateDir == "" || m.oneShot || runtimeType != "pi" {
		return nil
	}
	explicitByok := IsByokRuntimeModel(model)
	overlay := ReadOverlay(m.stateDir)
	if overlay != nil && overlay.Mode == "subscription" && !explicitByok {
		return nil
	}
	isByokMode := overlay != nil && overlay.Mode == "byok"
	creds, err := LoadByokCredentials(m.stateDir)
	if err != nil {
		if !isByokMode && !explicitByok {
			slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
			return nil
		}
		return err
	}
	if creds == nil {
		return nil
	}
	piBaseURL, piAPI, direct := DirectPiByokTarget(*creds)
	expectedModel := byokPiProviderID + "/" + creds.ModelID
	piDir := ManagedPiDir(m.stateDir)
	if isByokMode {
		if !overlay.NeedsCleanup && direct && overlay.Runtime == "pi" && overlay.GatewayURL == "" &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
			return nil
		}
	} else if direct && managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
		return nil
	}

	if m.waiting != nil {
		m.waiting()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}

	overlay = ReadOverlay(m.stateDir)
	if overlay != nil && overlay.Mode == "subscription" && !explicitByok {
		return nil
	}
	isByokMode = overlay != nil && overlay.Mode == "byok"
	creds, err = LoadByokCredentials(m.stateDir)
	if err != nil {
		if !isByokMode && !explicitByok {
			slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
			return nil
		}
		return err
	}
	if creds == nil {
		return nil
	}
	piBaseURL, piAPI, direct = DirectPiByokTarget(*creds)
	expectedModel = byokPiProviderID + "/" + creds.ModelID
	if isByokMode {
		if !overlay.NeedsCleanup && direct && overlay.Runtime == "pi" && overlay.GatewayURL == "" &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
			return nil
		}
		if !overlay.NeedsCleanup && !direct && m.byokProxy != nil && m.byokProxy.Matches(*creds) &&
			overlay.Runtime == "pi" && overlay.GatewayURL == m.byokProxy.GatewayURL() &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, m.byokProxy.PiBaseURL(creds.Protocol), piAPI) {
			return nil
		}
		previousPaths := m.readExecutableRuntimePaths()
		_, err = m.materializeByokLocked(*creds, previousPaths)
		return err
	}

	// Local, subscription (explicit BYOK model), or uninitialized mode: keep the
	// saved BYOK provider and any custom-path loopback proxy materialized inside
	// Pi's unified models.json without overwriting model-source.json or
	// settings.json's default. Only fail the call when it explicitly targeted BYOK.
	if direct && managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
		return nil
	}
	if !direct && m.byokProxy != nil && m.byokProxy.Matches(*creds) &&
		managedPiMatchesByok(m.stateDir, *creds, m.byokProxy.PiBaseURL(creds.Protocol), piAPI) {
		return nil
	}
	resolvedBaseURL, resolvedAPI, _, err := m.ensureByokTargetLocked(*creds)
	if err != nil {
		if explicitByok {
			return err
		}
		slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
		return nil
	}
	if _, _, err = SyncByokProviderOnly(m.stateDir, *creds, resolvedBaseURL, resolvedAPI); err != nil {
		if explicitByok {
			return err
		}
		slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
	}
	return nil
}

func gatewayAnswers(ctx context.Context, healthURL string) bool {
	requestCtx, cancel := context.WithTimeout(ctx, gatewayHealthTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, healthURL, nil)
	if err != nil {
		return false
	}
	client := http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return response.StatusCode == http.StatusOK
}
