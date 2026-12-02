package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type recordingEndCall struct {
	operationID  string
	terminalType string
	status       string
}

type recordingEventCall struct {
	operationID string
	agentID     string
	eventType   string
	payloadType string
	callID      string
}

type recordingProfiler struct {
	mu       sync.Mutex
	begins   []localmodels.OperationProfileStart
	prepares map[string]localmodels.PrepareProfileTimings
	events   []recordingEventCall
	ends     []recordingEndCall
}

func newRecordingProfiler() *recordingProfiler {
	return &recordingProfiler{
		prepares: make(map[string]localmodels.PrepareProfileTimings),
	}
}

func (r *recordingProfiler) BeginOperation(start localmodels.OperationProfileStart) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.begins = append(r.begins, start)
}

func (r *recordingProfiler) RecordPrepareTimings(operationID string, timings localmodels.PrepareProfileTimings) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.prepares[operationID] = timings
}

func (r *recordingProfiler) ObserveEvent(operationID, agentID string, event protocol.Event) {
	var payload struct {
		Type   string `json:"type"`
		CallID string `json:"call_id"`
	}
	if len(event.Payload) > 0 {
		_ = json.Unmarshal(event.Payload, &payload)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, recordingEventCall{
		operationID: operationID,
		agentID:     agentID,
		eventType:   event.Type,
		payloadType: payload.Type,
		callID:      payload.CallID,
	})
}

func (r *recordingProfiler) EndOperation(operationID, terminalType, status string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ends = append(r.ends, recordingEndCall{
		operationID:  operationID,
		terminalType: terminalType,
		status:       status,
	})
}

type piOperationResolver struct {
	model   string
	home    string
	workDir string
}

func (r piOperationResolver) Resolve(ctx context.Context, command protocol.Command, request json.RawMessage) (provider.OperationSpec, error) {
	spec, err := (fakeOperationResolver{}).Resolve(ctx, command, request)
	if err != nil {
		return provider.OperationSpec{}, err
	}
	spec.Provider = "pi"
	spec.Model = r.model
	spec.TenantID = command.TenantID
	spec.OwnerActorID = "owner-1"
	spec.AgentID = command.AgentID
	spec.ScopeID = command.ExecutionContextKey
	if r.workDir != "" {
		spec.WorkingDirectory = r.workDir
	}
	spec.Environment = map[string]string{
		"HOME": r.home,
	}
	return spec, nil
}

func (piOperationResolver) ValidateAgentRunner(ctx context.Context, command protocol.Command, request json.RawMessage) error {
	return (fakeOperationResolver{}).ValidateAgentRunner(ctx, command, request)
}

func TestDaemonInvokesOperationProfilerHooksForPiOperation(t *testing.T) {
	messages := make(chan native.Event, 3)
	messages <- native.Event{Kind: native.EventToolCall, InvocationID: "call-1", ToolName: "bash"}
	messages <- native.Event{Kind: native.EventToolOutput, InvocationID: "call-1", ToolName: "bash", Status: "completed", Output: "done"}
	messages <- native.Event{Kind: native.EventText, ID: "msg-1", Body: "hi"}
	close(messages)

	results := make(chan native.Outcome, 1)
	results <- native.Outcome{Status: "completed", Output: "ok", SessionID: "thread-1"}
	close(results)

	root := t.TempDir()
	homeDir := filepath.Join(root, "home")
	workDir := filepath.Join(root, "work")
	if err := os.MkdirAll(filepath.Join(homeDir, ".pi", "agent"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	prof := newRecordingProfiler()
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: piOperationResolver{model: "qwen3-8b", home: homeDir, workDir: workDir},
		Profiler:          prof,
		Executor: provider.Executor{
			RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
			TempBase:        filepath.Join(root, "temp"),
			NewBackend: func(string, native.Profile) (native.Runtime, error) {
				return fakeBackend{session: &native.Run{Events: messages, Outcome: results}}, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = stream

	cmd := daemonOperationStart("op-profile-pi", "agent-1")
	cmd.RuntimeType = "pi"
	cmd.Payload = json.RawMessage(`{"kind":"run.start","runtime":{"type":"pi"},"input":{"type":"text","text":"hello"}}`)
	if err := d.handleOperationStart(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()

	prof.mu.Lock()
	defer prof.mu.Unlock()

	if len(prof.begins) != 1 {
		t.Fatalf("BeginOperation count=%d, want 1", len(prof.begins))
	}
	begin := prof.begins[0]
	if begin.OperationID != "op-profile-pi" || begin.AgentID != "agent-1" || begin.Provider != "pi" || begin.Model != "qwen3-8b" {
		t.Fatalf("unexpected BeginOperation payload: %+v", begin)
	}
	if _, ok := prof.prepares["op-profile-pi"]; !ok {
		t.Fatalf("RecordPrepareTimings not called for op-profile-pi; got %+v", prof.prepares)
	}

	var sawToolCalled, sawToolReturned bool
	for _, ev := range prof.events {
		if ev.operationID != "op-profile-pi" {
			t.Fatalf("unexpected operation id in ObserveEvent: %+v", ev)
		}
		if ev.payloadType == "tool.called" && ev.callID == "call-1" {
			sawToolCalled = true
		}
		if ev.payloadType == "tool.returned" && ev.callID == "call-1" {
			sawToolReturned = true
		}
	}
	if !sawToolCalled || !sawToolReturned {
		t.Fatalf("missing expected tool events (called=%v returned=%v); events=%+v", sawToolCalled, sawToolReturned, prof.events)
	}

	if len(prof.ends) != 1 {
		t.Fatalf("EndOperation count=%d, want 1", len(prof.ends))
	}
	end := prof.ends[0]
	if end.operationID != "op-profile-pi" || end.terminalType != protocol.EventOperationCompleted || end.status != "completed" {
		t.Fatalf("unexpected EndOperation payload: %+v", end)
	}
}

func TestDaemonSkipsProfilerCaptureStartForNonPiProvider(t *testing.T) {
	messages := make(chan native.Event)
	close(messages)
	results := make(chan native.Outcome, 1)
	results <- native.Outcome{Status: "completed", Output: "ok", SessionID: "thread-1"}
	close(results)

	prof := newRecordingProfiler()
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: fakeOperationResolver{},
		Profiler:          prof,
		Executor: provider.Executor{
			NewBackend: func(string, native.Profile) (native.Runtime, error) {
				return fakeBackend{session: &native.Run{Events: messages, Outcome: results}}, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = stream

	cmd := daemonOperationStart("op-profile-codex", "agent-1")
	if err := d.handleOperationStart(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()

	prof.mu.Lock()
	defer prof.mu.Unlock()

	if len(prof.begins) != 0 {
		t.Fatalf("BeginOperation should not run for non-pi provider, got %+v", prof.begins)
	}
	if len(prof.prepares) != 0 {
		t.Fatalf("RecordPrepareTimings should not run for non-pi provider, got %+v", prof.prepares)
	}
}
