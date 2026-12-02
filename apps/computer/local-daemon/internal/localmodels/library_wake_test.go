package localmodels

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRecoverAfterWakeNoOpWhenToolNotInstalled(t *testing.T) {
	library := newLibrary(t, nil, &recorder{}, time.Second)
	unhealthyCalled := false
	library.RecoverAfterWake(t.Context(), func([]string, []string) {
		unhealthyCalled = true
	})
	if unhealthyCalled {
		t.Fatal("onUnhealthy ran when tool is not installed")
	}
}

func TestRecoverAfterWakeHealthyLoadedModelDoesNotReload(t *testing.T) {
	engine := startHealthServer(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
	library := newEnsureLibrary(t, fake, 0)
	library.healthCheck = gatewayAnswers
	library.progressInterval = time.Hour
	library.Refresh(t.Context())
	if err := library.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	before := len(fake.calls())
	unhealthyCalled := false
	library.RecoverAfterWake(t.Context(), func([]string, []string) {
		unhealthyCalled = true
	})
	if unhealthyCalled {
		t.Fatal("onUnhealthy ran for a healthy local model server")
	}
	if after := len(fake.calls()); after != before {
		t.Fatalf("healthy wake ran localmodels subprocesses: %v", fake.calls()[before:])
	}
}

func TestRecoverAfterWakeDoesNotLoadIdleOrUserStoppedModels(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	library := newEnsureLibrary(t, fake, 0)
	library.healthCheck = gatewayAnswers
	library.progressInterval = time.Hour
	library.Refresh(t.Context())
	if err := library.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	library.RecoverAfterWake(t.Context(), nil)
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("loaded an idle model on wake: %v", loads)
	}

	// Load the model, explicitly unload it as the user, and simulate wake
	// with a dead engine endpoint: user-stopped models must never be revived.
	engine := startHealthServer(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
	library.Refresh(t.Context())
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	if refusal, answered := library.Act(t.Context(), Action{Name: ActionUnload, Model: testModel}, soon()); !answered || refusal != nil {
		t.Fatalf("unload answered=%v refusal=%+v", answered, refusal)
	}
	engine.Close()
	library.RecoverAfterWake(t.Context(), nil)
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("revived a user-stopped model on wake: %v", loads)
	}
}

func TestRecoverAfterWakeSkipsModelBeingUnloaded(t *testing.T) {
	engine := startHealthServer(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
	library := newEnsureLibrary(t, fake, 0)
	library.healthCheck = gatewayAnswers
	library.progressInterval = time.Hour
	library.Refresh(t.Context())
	if err := library.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Simulate an active unload (idle sweeper or subscription mode switch)
	// whose engine just exited before the post-unload Refresh completed.
	engine.Close()
	library.mu.Lock()
	library.unloading[testModel] = struct{}{}
	library.mu.Unlock()

	unhealthyCalled := false
	library.RecoverAfterWake(t.Context(), func([]string, []string) {
		unhealthyCalled = true
	})
	if unhealthyCalled {
		t.Fatal("onUnhealthy ran for a model currently being unloaded")
	}
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("wake reloaded an unloading model: %v", loads)
	}
}

func TestRecoverAfterWakeReloadsUnhealthyEngineAndUpdatesDirectPiProfile(t *testing.T) {
	engine := startHealthServer(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
	library := newEnsureLibrary(t, fake, 0)
	library.healthCheck = gatewayAnswers
	library.progressInterval = time.Hour
	library.Refresh(t.Context())
	if err := library.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Simulate the engine crashing or losing its GPU context during sleep.
	engine.Close()
	failed := model(testModel, "failed")
	failed["error"] = map[string]any{
		"code":   "HEALTH_CHECK_FAILED",
		"detail": "the model server does not answer; load it again",
	}
	fake.write("status.json", status(failed))
	recoveredEngine := startHealthServer(t)
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
		StatusAfter: statusJSON(loadedRowWithBaseURL(recoveredEngine.URL + "/v1")),
	})

	var gotIDs, gotPiModels []string
	var loadsAtCallback int
	library.RecoverAfterWake(t.Context(), func(modelIDs, piModels []string) {
		gotIDs = append([]string(nil), modelIDs...)
		gotPiModels = append([]string(nil), piModels...)
		loadsAtCallback = len(callsWithPrefix(fake, "load "))
	})

	if !slices.Equal(gotIDs, []string{testModel}) || !slices.Equal(gotPiModels, []string{testPiModel}) {
		t.Fatalf("callback got ids=%v piModels=%v", gotIDs, gotPiModels)
	}
	if loadsAtCallback != 0 {
		t.Fatalf("load started before onUnhealthy callback (loads=%d)", loadsAtCallback)
	}
	if unloads, loads := callsWithPrefix(fake, "unload "), callsWithPrefix(fake, "load "); len(unloads) != 1 || len(loads) != 1 {
		t.Fatalf("unloads=%v loads=%v", unloads, loads)
	}
	if row := modelState(*library.Snapshot(), testModel); row == nil || row.State != "loaded" {
		t.Fatalf("snapshot row = %+v, want loaded after wake recovery", row)
	}

	// Direct-Pi models.json must point at the recovered engine's loopback URL.
	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(fake.state), "models.json"))
	if err != nil {
		t.Fatalf("read direct-Pi models.json: %v", err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse direct-Pi models.json: %v", err)
	}
	providerID, _, _ := strings.Cut(NormalizeLocalPiModel(testPiModel), "/")
	if got := doc.Providers[providerID].BaseURL; got != recoveredEngine.URL+"/v1" {
		t.Fatalf("models.json baseUrl = %q, want %q", got, recoveredEngine.URL+"/v1")
	}
}

func TestRecoverAfterWakeRefreshesActiveDownload(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "downloading")))
	library := newEnsureLibrary(t, fake, 0)
	library.healthCheck = gatewayAnswers
	library.progressInterval = time.Hour
	library.Refresh(t.Context())
	if err := library.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Simulate the download failing during sleep; wake must refresh immediately
	// so the UI transitions out of the frozen downloading percentage.
	failed := model(testModel, "failed")
	failed["error"] = map[string]any{"code": "NETWORK_UNAVAILABLE", "detail": "connection reset"}
	fake.write("status.json", status(failed))

	library.RecoverAfterWake(t.Context(), nil)
	row := modelState(*library.Snapshot(), testModel)
	if row == nil || row.State != "failed" {
		t.Fatalf("snapshot row = %+v, want failed after wake refresh", row)
	}
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("wake loaded a failed download: %v", loads)
	}
}

func TestRecoverAfterWakeHonorsCloseAndCanceledContext(t *testing.T) {
	engine := startHealthServer(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
	library := newEnsureLibrary(t, fake, 0)
	library.progressInterval = time.Hour
	library.Refresh(t.Context())
	if err := library.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	var probes atomic.Int32
	library.healthCheck = func(ctx context.Context, healthURL string) bool {
		probes.Add(1)
		return gatewayAnswers(ctx, healthURL)
	}

	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	library.RecoverAfterWake(canceled, nil)
	if got := probes.Load(); got != 0 {
		t.Fatalf("canceled context ran %d health probes", got)
	}

	library.Close()
	library.RecoverAfterWake(t.Context(), nil)
	if got := probes.Load(); got != 0 {
		t.Fatalf("closed library ran %d health probes", got)
	}
}

func TestModelSourceRecoverAfterWakeDirectByokAndCustomPathProxy(t *testing.T) {
	// 1. Standard direct-Pi BYOK needs no localmodels Tool and no loopback proxy:
	// healthy wake is a pure local check with zero HTTP probes and no onUnhealthy.
	directStateDir := t.TempDir()
	directCreds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-direct-wake",
		ModelID:       "gpt-4o",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(directStateDir, directCreds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, directStateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/gpt-4o",
		"model_label":   "gpt-4o",
		"gateway_url":   nil,
		"environment": map[string]string{
			"PI_CODING_AGENT_DIR": ManagedPiDir(directStateDir),
		},
	})
	directMS := NewModelSource(ModelSourceOptions{StateDirectory: directStateDir})
	defer directMS.Close()
	if err := directMS.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("direct EnsureGateway: %v", err)
	}
	directUnhealthy := false
	directProbed := false
	directMS.healthCheck = func(context.Context, string) bool {
		directProbed = true
		return true
	}
	if err := directMS.RecoverAfterWake(t.Context(), func() { directUnhealthy = true }); err != nil {
		t.Fatalf("direct RecoverAfterWake: %v", err)
	}
	if directUnhealthy || directProbed {
		t.Fatalf("direct BYOK wake unhealthy=%v probed=%v, want false/false", directUnhealthy, directProbed)
	}

	// 2. Custom non-standard BYOK path uses the in-process loopback path proxy
	// (still without localmodels Tool): healthy wake keeps the same proxy URL;
	// unhealthy wake invokes onUnhealthy, rebinds a fresh loopback proxy, and
	// updates models.json and model-source.json.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	defer upstream.Close()

	proxyStateDir := t.TempDir()
	proxyCreds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/custom",
		Endpoint:      "/my-chat",
		APIKey:        "sk-proxy-wake",
		ModelID:       "custom-model",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(proxyStateDir, proxyCreds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, proxyStateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/custom-model",
		"model_label":   "custom-model",
		"gateway_url":   nil,
		"environment": map[string]string{
			"PI_CODING_AGENT_DIR": ManagedPiDir(proxyStateDir),
		},
	})
	proxyMS := NewModelSource(ModelSourceOptions{StateDirectory: proxyStateDir, HTTPClient: upstream.Client()})
	defer proxyMS.Close()
	if err := proxyMS.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("proxy EnsureGateway: %v", err)
	}
	initialOverlay := ReadOverlay(proxyStateDir)
	if initialOverlay == nil || initialOverlay.GatewayURL == "" {
		t.Fatalf("expected loopback proxy URL, got %+v", initialOverlay)
	}

	proxyUnhealthy := false
	if err := proxyMS.RecoverAfterWake(t.Context(), func() { proxyUnhealthy = true }); err != nil {
		t.Fatalf("healthy proxy RecoverAfterWake: %v", err)
	}
	if proxyUnhealthy {
		t.Fatal("healthy custom-path BYOK proxy invoked onUnhealthy")
	}
	if afterHealthy := ReadOverlay(proxyStateDir); afterHealthy == nil || afterHealthy.GatewayURL != initialOverlay.GatewayURL {
		t.Fatalf("healthy proxy was replaced: got %+v, want %s", afterHealthy, initialOverlay.GatewayURL)
	}

	// Simulate the loopback proxy failing /health after sleep.
	proxyMS.healthCheck = func(context.Context, string) bool { return false }
	var gatewayURLAtCallback string
	if err := proxyMS.RecoverAfterWake(t.Context(), func() {
		proxyUnhealthy = true
		if cur := ReadOverlay(proxyStateDir); cur != nil {
			gatewayURLAtCallback = cur.GatewayURL
		}
	}); err != nil {
		t.Fatalf("unhealthy proxy RecoverAfterWake: %v", err)
	}
	if !proxyUnhealthy {
		t.Fatal("unhealthy custom-path BYOK proxy did not invoke onUnhealthy")
	}
	if gatewayURLAtCallback != initialOverlay.GatewayURL {
		t.Fatalf("onUnhealthy ran after proxy replacement: got %q, want %q", gatewayURLAtCallback, initialOverlay.GatewayURL)
	}
	recoveredOverlay := ReadOverlay(proxyStateDir)
	if recoveredOverlay == nil || recoveredOverlay.GatewayURL == "" || recoveredOverlay.GatewayURL == initialOverlay.GatewayURL {
		t.Fatalf("expected new loopback proxy URL after recovery, got %+v (old %s)", recoveredOverlay, initialOverlay.GatewayURL)
	}
	if !gatewayAnswers(t.Context(), recoveredOverlay.GatewayURL+"/health") {
		t.Fatalf("recovered loopback proxy does not answer /health at %s", recoveredOverlay.GatewayURL)
	}
	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(proxyStateDir), "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse models.json: %v", err)
	}
	if got := doc.Providers[byokPiProviderID].BaseURL; got != recoveredOverlay.GatewayURL+"/v1" {
		t.Fatalf("models.json BYOK baseUrl = %q, want %q", got, recoveredOverlay.GatewayURL+"/v1")
	}
}

func TestEnsureLoadedDoesNotExpirePrematurelyAcrossSimulatedSleep(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	release := holdLoad(t, fake)
	library := newEnsureLibrary(t, fake, 40*time.Millisecond)
	// Freeze awake clock at 10ms while real wall/timer time exceeds 40ms
	// (simulating Windows InterruptTime advancing across system sleep).
	var awakeNanos atomic.Int64
	library.awakeClock = func() time.Duration { return time.Duration(awakeNanos.Load()) }

	done := make(chan error, 1)
	go func() { done <- library.EnsureLoaded(t.Context(), testPiModel) }()
	waitFor(t, "the load call", func() bool { return len(callsWithPrefix(fake, "load ")) == 1 })

	awakeNanos.Store(int64(10 * time.Millisecond))
	time.Sleep(80 * time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("EnsureLoaded expired prematurely during simulated sleep: %v", err)
	default:
	}

	release()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("EnsureLoaded failed after release: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("EnsureLoaded did not finish after load completed")
	}
}

func TestRecoverAfterWakeDoesNotTrustPreSettleSnapshotAfterBusyInstallerLock(t *testing.T) {
	engine := startHealthServer(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))

	// Hold operation.sqlite so settling observes a busy installer lock while
	// startup Refresh caches a pre-settle "loaded" snapshot.
	releaseLock := holdInstallerLock(t, installerLockPath(&fake.tool))
	library := newEnsureLibrary(t, fake, 0)
	quickLockRetry(library)
	library.healthCheck = gatewayAnswers
	library.progressInterval = time.Hour
	probes := busyProbes(library)
	library.StartSettling()
	drainAndAwait(t, probes)

	library.Refresh(t.Context())
	if library.settled() {
		t.Fatal("library settled while installer lock was still held")
	}

	// Simulate the previous quit's --stop unloading the model before
	// releasing operation.sqlite.
	engine.Close()
	fake.write("status.json", status(model(testModel, "idle")))
	releaseLock()

	unhealthyCalled := false
	library.RecoverAfterWake(t.Context(), func([]string, []string) {
		unhealthyCalled = true
	})
	if unhealthyCalled {
		t.Fatal("onUnhealthy ran for a stale pre-settle snapshot")
	}
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("wake reloaded a model from an unsettled snapshot: %v", loads)
	}
	if row := modelState(*library.Snapshot(), testModel); row == nil || row.State != "idle" {
		t.Fatalf("snapshot row = %+v, want idle after post-settle wake refresh", row)
	}
}
