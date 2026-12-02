package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeWakeStream struct {
	mu           sync.Mutex
	probeCount   int
	probeTimeout time.Duration
	events       []protocol.Event
}

func (s *fakeWakeStream) Receive(ctx context.Context) (protocol.Command, error) {
	<-ctx.Done()
	return protocol.Command{}, ctx.Err()
}

func (s *fakeWakeStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	s.events = append(s.events, event)
	s.mu.Unlock()
	return nil
}

func (s *fakeWakeStream) Close() error { return nil }

func (s *fakeWakeStream) ProbeLiveness(timeout time.Duration) error {
	s.mu.Lock()
	s.probeCount++
	s.probeTimeout = timeout
	s.mu.Unlock()
	return nil
}

type fakeWakeLocalModels struct {
	fakeLocalModels
	mu        sync.Mutex
	calls     int
	onRecover func(ctx context.Context, onUnhealthy func(modelIDs, piModels []string))
}

func (f *fakeWakeLocalModels) RecoverAfterWake(ctx context.Context, onUnhealthy func(modelIDs, piModels []string)) {
	f.mu.Lock()
	f.calls++
	fn := f.onRecover
	f.mu.Unlock()
	if fn != nil {
		fn(ctx, onUnhealthy)
	}
}

type fakeWakeModelSource struct {
	gatewayMode string
	onRecover   func(ctx context.Context, onUnhealthy func()) error
}

func (f *fakeWakeModelSource) Status(context.Context) (wire.ModelSourceStatus, error) {
	return wire.ModelSourceStatus{}, nil
}

func (f *fakeWakeModelSource) TestByok(context.Context, wire.ByokConfigInput) (wire.ByokTestResult, error) {
	return wire.ByokTestResult{}, nil
}

func (f *fakeWakeModelSource) ListByokModels(context.Context, wire.ByokConfigInput) (wire.ByokModelList, error) {
	return wire.ByokModelList{}, nil
}

func (f *fakeWakeModelSource) Apply(context.Context, localmodels.ModelSourceApply) (wire.ModelSourceStatus, error) {
	return wire.ModelSourceStatus{}, nil
}

func (f *fakeWakeModelSource) EnsureGateway(context.Context, string) error { return nil }

func (f *fakeWakeModelSource) GatewayMode(runtimeType string) string {
	if runtimeType == "pi" {
		return f.gatewayMode
	}
	return ""
}

func (f *fakeWakeModelSource) RecoverAfterWake(ctx context.Context, onUnhealthy func()) error {
	if f.onRecover != nil {
		return f.onRecover(ctx, onUnhealthy)
	}
	return nil
}

func TestHandlePowerResumeProbesGatewayAndInterruptsOnlyMatchingUnhealthyRuns(t *testing.T) {
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	stream := &fakeWakeStream{}

	const directLocalModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"
	const otherLocalModel = "localmodels-lib-gemma3-4b/Gemma3-4B"
	const byokModel = "localmodels-byok/custom-model"

	var directLocalCancelled, legacyLocalCancelled, otherLocalCancelled atomic.Bool
	var byokCancelled, codexCancelled, postWakeCancelled atomic.Bool
	var localInvokeCancelled, byokInvokeCancelled, codexInvokeCancelled atomic.Bool

	lib := &fakeWakeLocalModels{
		onRecover: func(_ context.Context, onUnhealthy func(modelIDs, piModels []string)) {
			onUnhealthy([]string{"qwen3-4b:Q4_K_M"}, []string{directLocalModel})
		},
	}

	d := &Daemon{
		now:             func() time.Time { return now },
		operationStream: stream,
		localModels:     lib,
		modelSource:     &fakeWakeModelSource{gatewayMode: "local"},
		activeOperations: map[string]*activeOperation{
			"op-local-direct": {
				identity:  OperationIdentity{OperationID: "op-local-direct", RuntimeType: "pi"},
				model:     directLocalModel,
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { directLocalCancelled.Store(true) },
			},
			"op-local-legacy": {
				identity:  OperationIdentity{OperationID: "op-local-legacy", RuntimeType: "pi"},
				model:     localRunModel,
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { legacyLocalCancelled.Store(true) },
			},
			"op-local-other": {
				identity:  OperationIdentity{OperationID: "op-local-other", RuntimeType: "pi"},
				model:     otherLocalModel,
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { otherLocalCancelled.Store(true) },
			},
			"op-byok-coexisting": {
				identity:  OperationIdentity{OperationID: "op-byok-coexisting", RuntimeType: "pi"},
				model:     byokModel,
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { byokCancelled.Store(true) },
			},
			"op-codex-prewake": {
				identity:  OperationIdentity{OperationID: "op-codex-prewake", RuntimeType: "codex"},
				model:     "gpt-5",
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { codexCancelled.Store(true) },
			},
			"op-local-postwake": {
				identity:  OperationIdentity{OperationID: "op-local-postwake", RuntimeType: "pi"},
				model:     directLocalModel,
				startedAt: now.Add(time.Second),
				running:   true,
				cancel:    func() { postWakeCancelled.Store(true) },
			},
		},
		modelInvokes: map[string]*modelInvoke{
			"inv-local": {
				id:          "inv-local",
				runtimeType: "pi",
				model:       localRunModel,
				startedAt:   now.Add(-time.Minute),
				cancel:      func() { localInvokeCancelled.Store(true) },
			},
			"inv-byok": {
				id:          "inv-byok",
				runtimeType: "pi",
				model:       byokModel,
				startedAt:   now.Add(-time.Minute),
				cancel:      func() { byokInvokeCancelled.Store(true) },
			},
			"inv-codex": {
				id:          "inv-codex",
				runtimeType: "codex",
				model:       "gpt-5",
				startedAt:   now.Add(-time.Minute),
				cancel:      func() { codexInvokeCancelled.Store(true) },
			},
		},
	}

	d.HandlePowerResume(t.Context(), 5*time.Minute)

	stream.mu.Lock()
	probed, timeout := stream.probeCount, stream.probeTimeout
	stream.mu.Unlock()
	if probed != 1 || timeout != wakeGatewayProbeTimeout {
		t.Fatalf("gateway probe count=%d timeout=%s", probed, timeout)
	}
	if !directLocalCancelled.Load() || !legacyLocalCancelled.Load() {
		t.Fatalf("pre-wake local-model Runs not interrupted: direct=%v legacy=%v",
			directLocalCancelled.Load(), legacyLocalCancelled.Load())
	}
	if d.activeOperations["op-local-direct"].reason != sleepInterruptedLocalModelReason {
		t.Fatalf("reason = %q, want %q", d.activeOperations["op-local-direct"].reason, sleepInterruptedLocalModelReason)
	}
	if otherLocalCancelled.Load() {
		t.Fatal("unrelated healthy local-model Run was interrupted")
	}
	if byokCancelled.Load() {
		t.Fatal("coexisting BYOK Pi Run was interrupted by local-model failure")
	}
	if codexCancelled.Load() {
		t.Fatal("unrelated codex Run was interrupted")
	}
	if postWakeCancelled.Load() {
		t.Fatal("post-wake local-model Run was interrupted")
	}
	if !localInvokeCancelled.Load() {
		t.Fatal("pre-wake local-model invoke was not cancelled")
	}
	if byokInvokeCancelled.Load() || codexInvokeCancelled.Load() {
		t.Fatalf("unrelated model invokes cancelled: byok=%v codex=%v",
			byokInvokeCancelled.Load(), codexInvokeCancelled.Load())
	}
}

func TestHandlePowerResumeByokProxyFailureInterruptsOnlyByokPiRuns(t *testing.T) {
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	var byokRunCancelled, defaultByokCancelled, localRunCancelled, codexRunCancelled atomic.Bool
	var byokInvokeCancelled, localInvokeCancelled atomic.Bool

	ms := &fakeWakeModelSource{
		gatewayMode: "byok",
		onRecover: func(_ context.Context, onUnhealthy func()) error {
			onUnhealthy()
			return nil
		},
	}

	d := &Daemon{
		now:         func() time.Time { return now },
		modelSource: ms,
		activeOperations: map[string]*activeOperation{
			"op-byok": {
				identity:  OperationIdentity{OperationID: "op-byok", RuntimeType: "pi"},
				model:     "localmodels-byok/custom-model",
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { byokRunCancelled.Store(true) },
			},
			"op-byok-default": {
				identity:  OperationIdentity{OperationID: "op-byok-default", RuntimeType: "pi"},
				model:     "",
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { defaultByokCancelled.Store(true) },
			},
			"op-local-coexisting": {
				identity:  OperationIdentity{OperationID: "op-local-coexisting", RuntimeType: "pi"},
				model:     "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { localRunCancelled.Store(true) },
			},
			"op-codex": {
				identity:  OperationIdentity{OperationID: "op-codex", RuntimeType: "codex"},
				model:     "gpt-5",
				startedAt: now.Add(-time.Minute),
				running:   true,
				cancel:    func() { codexRunCancelled.Store(true) },
			},
		},
		modelInvokes: map[string]*modelInvoke{
			"inv-byok": {
				id:          "inv-byok",
				runtimeType: "pi",
				model:       "localmodels-byok/custom-model",
				startedAt:   now.Add(-time.Minute),
				cancel:      func() { byokInvokeCancelled.Store(true) },
			},
			"inv-local": {
				id:          "inv-local",
				runtimeType: "pi",
				model:       "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
				startedAt:   now.Add(-time.Minute),
				cancel:      func() { localInvokeCancelled.Store(true) },
			},
		},
	}

	d.HandlePowerResume(t.Context(), 2*time.Minute)

	if !byokRunCancelled.Load() || !defaultByokCancelled.Load() {
		t.Fatalf("BYOK Runs not interrupted: explicit=%v default=%v",
			byokRunCancelled.Load(), defaultByokCancelled.Load())
	}
	if d.activeOperations["op-byok"].reason != sleepInterruptedByokProxyReason {
		t.Fatalf("reason = %q, want %q", d.activeOperations["op-byok"].reason, sleepInterruptedByokProxyReason)
	}
	if localRunCancelled.Load() || codexRunCancelled.Load() {
		t.Fatalf("non-BYOK Runs interrupted: local=%v codex=%v",
			localRunCancelled.Load(), codexRunCancelled.Load())
	}
	if !byokInvokeCancelled.Load() {
		t.Fatal("pre-wake BYOK model invoke was not cancelled")
	}
	if localInvokeCancelled.Load() {
		t.Fatal("coexisting local-model invoke was cancelled by BYOK proxy recovery")
	}
}

func TestHandlePowerResumeSettlesPreWakeLocalRunAsCancelled(t *testing.T) {
	stream := &fakeWakeStream{}
	ledger := NewMemoryLedger()
	command := protocol.Command{
		Type: protocol.CommandOperationStart, CommandID: "cmd-wake", ProtocolVersion: "2",
		TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
		AgentID: "agent-1", OperationID: "op-sleep-1", ConnectionEpoch: 1, RunnerRevision: 1,
		Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1", RuntimeType: "pi",
		OperationKind: "run.start", ExecutionContextKey: "ctx-1", RuntimeInstanceID: "rt-1",
		ContextViewRef: testContextViewRef,
	}
	if _, err := ledger.Begin(t.Context(), operationIdentity(command)); err != nil {
		t.Fatal(err)
	}
	opCtx, opCancel := context.WithCancel(t.Context())
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	d := &Daemon{
		now:             func() time.Time { return now },
		ledger:          ledger,
		operationStream: stream,
		activeOperations: map[string]*activeOperation{
			command.OperationID: {
				identity:  operationIdentity(command),
				model:     localRunModel,
				startedAt: now.Add(-2 * time.Minute),
				running:   true,
				ctx:       opCtx,
				cancel:    opCancel,
			},
		},
		modelInvokes: map[string]*modelInvoke{},
	}

	d.interruptOperationsForWake(now, "local", []string{localRunModel})
	if !errors.Is(opCtx.Err(), context.Canceled) {
		t.Fatalf("operation context not cancelled: %v", opCtx.Err())
	}
	d.finishOperation(t.Context(), command, provider.OperationSpec{
		Provider: "pi", Model: localRunModel, OperationKind: "run.start",
	}, provider.Result{
		Status:           "cancelled",
		Error:            "operation cancelled",
		CleanupConfirmed: true,
	})

	stream.mu.Lock()
	events := append([]protocol.Event(nil), stream.events...)
	stream.mu.Unlock()
	if len(events) != 1 || events[0].Type != protocol.EventOperationCancelled {
		t.Fatalf("events = %+v, want single operation.cancelled", events)
	}
	var payload struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Reason != sleepInterruptedLocalModelReason {
		t.Fatalf("cancelled reason = %q, want %q", payload.Reason, sleepInterruptedLocalModelReason)
	}
}

func TestHandlePowerResumeCoalescesAndSkipsWhenClosing(t *testing.T) {
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	var calls atomic.Int32
	lib := &fakeWakeLocalModels{
		onRecover: func(context.Context, func([]string, []string)) {
			if calls.Add(1) == 1 {
				entered <- struct{}{}
				<-release
			}
		},
	}
	d := &Daemon{
		now:              time.Now,
		localModels:      lib,
		activeOperations: map[string]*activeOperation{},
		modelInvokes:     map[string]*modelInvoke{},
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		d.HandlePowerResume(t.Context(), time.Minute)
	}()
	<-entered
	d.HandlePowerResume(t.Context(), 2*time.Minute)
	d.HandlePowerResume(t.Context(), 3*time.Minute)
	close(release)
	wg.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("calls = %d, want 2 (initial + 1 coalesced follow-up)", got)
	}

	d.closing = true
	d.HandlePowerResume(t.Context(), time.Minute)
	if got := calls.Load(); got != 2 {
		t.Fatalf("closing daemon ran wake recovery: calls = %d", got)
	}
}
