package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestReadProfileConfigDefaultsAndOverrides(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	defaults := ReadProfileConfig(map[string]string{}, stateDir)
	if !defaults.Enabled {
		t.Fatalf("Enabled = false, want true by default on profiler branch")
	}
	if defaults.NsysEnabled {
		t.Fatalf("NsysEnabled = true, want false by default (zero-injection mode)")
	}
	if !defaults.CPUStacks {
		t.Fatalf("CPUStacks = false, want true by default")
	}
	if defaults.ProfileDir != filepath.Join(stateDir, "profiles") {
		t.Fatalf("ProfileDir = %q, want %q", defaults.ProfileDir, filepath.Join(stateDir, "profiles"))
	}
	if defaults.CUDAGraphTrace != "graph" || defaults.SampleMs != 10 {
		t.Fatalf("unexpected defaults: %+v", defaults)
	}
	disabled := ReadProfileConfig(map[string]string{"LOCALMODELS_PROFILE": "0"}, stateDir)
	if disabled.Enabled {
		t.Fatalf("Enabled = true for LOCALMODELS_PROFILE=0, want false")
	}

	customDir := filepath.Join(t.TempDir(), "custom")
	custom := ReadProfileConfig(map[string]string{
		"LOCALMODELS_PROFILE":            "1",
		"LOCALMODELS_PROFILE_NSYS":       "1",
		"LOCALMODELS_PROFILE_CPU_STACKS": "0",
		"LOCALMODELS_PROFILE_DIR":        customDir,
		"LOCALMODELS_PROFILE_EXPORT":     "perfetto,html",
		"LOCALMODELS_PROFILE_CUDA_GRAPH": "node",
		"LOCALMODELS_PROFILE_NSYS_BIN":   "C:\\nsys.exe",
		"LOCALMODELS_PROFILE_SAMPLE_MS":  "2",
	}, stateDir)
	if !custom.Enabled || !custom.NsysEnabled || custom.CPUStacks || custom.ProfileDir != customDir || custom.ExportFormats != "perfetto,html" ||
		custom.CUDAGraphTrace != "node" || custom.NsysBin != "C:\\nsys.exe" || custom.SampleMs != 5 {
		t.Fatalf("unexpected custom config: %+v", custom)
	}
}

func TestNewProfilerReturnsNilWhenDisabled(t *testing.T) {
	p := NewProfiler(ProfilerOptions{
		Tool:        &Tool{Python: "python3", ModuleDirectory: t.TempDir(), BaseDirectory: t.TempDir()},
		Environment: map[string]string{"LOCALMODELS_PROFILE": "0"},
		StateDir:    t.TempDir(),
	})
	if p != nil {
		t.Fatalf("NewProfiler = %v, want nil when disabled", p)
	}
}

func TestNewProfilerSupportsToolHandle(t *testing.T) {
	empty := NewProfiler(ProfilerOptions{
		ToolHandle:  NewToolHandle(nil),
		Environment: map[string]string{"LOCALMODELS_PROFILE": "1"},
		StateDir:    t.TempDir(),
	})
	if empty != nil {
		t.Fatalf("NewProfiler with nil ToolHandle.Current() = %v, want nil", empty)
	}

	toolA := &Tool{Python: "python3", ModuleDirectory: t.TempDir(), BaseDirectory: t.TempDir()}
	handle := NewToolHandle(toolA)
	p := NewProfiler(ProfilerOptions{
		ToolHandle:  handle,
		Environment: map[string]string{"LOCALMODELS_PROFILE": "1"},
		StateDir:    t.TempDir(),
	})
	if p == nil {
		t.Fatal("expected non-nil Profiler with ToolHandle")
	}
	toolB := &Tool{Python: "python3-next", ModuleDirectory: t.TempDir(), BaseDirectory: t.TempDir()}
	handle.Swap(toolB)
	if got := p.toolHandle.Current(); got == nil || got.Python != "python3-next" {
		t.Fatalf("toolHandle.Current() after swap = %+v, want python3-next", got)
	}
}

func TestProfilerRefcountLifecycleAndMultiAgentAppEvents(t *testing.T) {
	baseDir := t.TempDir()
	profileDir := filepath.Join(t.TempDir(), "profiles")
	var mu sync.Mutex
	var cliCalls [][]string

	clockMs := int64(1_764_600_000_000)
	p := NewProfiler(ProfilerOptions{
		Tool: &Tool{
			Python:          "python3",
			ModuleDirectory: baseDir,
			StateDirectory:  filepath.Join(baseDir, "state"),
			BaseDirectory:   baseDir,
		},
		Environment: map[string]string{
			"LOCALMODELS_PROFILE":     "1",
			"LOCALMODELS_PROFILE_DIR": profileDir,
		},
		StateDir:  t.TempDir(),
		DaemonPID: 4242,
		Now:       func() time.Time { return time.UnixMilli(clockMs) },
		RunCLI: func(_ context.Context, args []string) ([]byte, error) {
			mu.Lock()
			cliCalls = append(cliCalls, append([]string(nil), args...))
			mu.Unlock()
			return []byte(`{"ok":true,"outputs":{"html":"out.html"}}`), nil
		},
	})
	if p == nil {
		t.Fatal("expected non-nil Profiler")
	}

	p.BeginOperation(OperationProfileStart{
		OperationID:         "op-1",
		AgentID:             "room-coordinator",
		OperationKind:       "run.start",
		ExecutionContextKey: `["meta","room-coordinator","room","room_alpha_01"]`,
		Provider:            "pi",
		Model:               "qwen3-8b",
		StartedAtUnixMs:     clockMs,
	})
	p.RecordPrepareTimings("op-1", PrepareProfileTimings{LocalModelMs: 4, StartMs: 6})

	// Overlapping concurrent Task alter_ego in the same Room joins without starting a duplicate capture.
	p.BeginOperation(OperationProfileStart{
		OperationID:         "op-2",
		AgentID:             "room-coordinator",
		RoomID:              "room_alpha_01",
		OperationKind:       "run.start",
		ExecutionContextKey: `["alter_ego","room-coordinator","task_web_audit_04"]`,
		Provider:            "pi",
		Model:               "qwen3-8b",
		StartedAtUnixMs:     clockMs + 50,
	})

	p.ObserveEvent("op-1", "room-coordinator", protocol.Event{
		Type:   protocol.EventOperationEvent,
		SentAt: time.UnixMilli(clockMs + 10),
		Payload: json.RawMessage(`{
			"type":"model.responded",
			"model":"qwen3-8b",
			"started_at_unix_ms":1764600000010,
			"first_item_at_unix_ms":1764600000025,
			"responded_at_unix_ms":1764600000080,
			"usage":{"input":120,"output":24}
		}`),
	})
	p.ObserveEvent("op-1", "room-coordinator", protocol.Event{
		Type:    protocol.EventOperationEvent,
		SentAt:  time.UnixMilli(clockMs + 85),
		Payload: json.RawMessage(`{"type":"tool.called","call_id":"c1","tool_name":"browser_open","observed_at_unix_ms":1764600000084,"agent":{"id":"browser-worker","parent_call_id":"c0"}}`),
	})
	p.ObserveEvent("op-1", "room-coordinator", protocol.Event{
		Type:    protocol.EventOperationEvent,
		SentAt:  time.UnixMilli(clockMs + 140),
		Payload: json.RawMessage(`{"type":"tool.returned","call_id":"c1","tool_name":"browser_open","observed_at_unix_ms":1764600000138,"is_error":false}`),
	})

	// First operation completes while op-2 is still running (refcount 2 -> 1): stop must not run yet.
	p.EndOperation("op-1", protocol.EventOperationCompleted, "completed")
	mu.Lock()
	for _, call := range cliCalls {
		if strings.Join(call, " ") != "" && strings.Contains(strings.Join(call, " "), " stop ") {
			mu.Unlock()
			t.Fatalf("unexpected early profile stop while op-2 active: %v", cliCalls)
		}
	}
	mu.Unlock()

	// Final operation finishes (1 -> 0): writes app-events.json and exports.
	p.EndOperation("op-2", protocol.EventOperationCompleted, "completed")
	p.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(cliCalls) != 2 {
		t.Fatalf("cliCalls len = %d (%v), want 2 (start and stop)", len(cliCalls), cliCalls)
	}
	if !strings.Contains(strings.Join(cliCalls[0], " "), "profile start") {
		t.Fatalf("first CLI call = %v, want profile start", cliCalls[0])
	}
	if !strings.Contains(strings.Join(cliCalls[1], " "), "profile stop") {
		t.Fatalf("second CLI call = %v, want profile stop", cliCalls[1])
	}

	entries, err := os.ReadDir(profileDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 capture directory under %s, got %v (err=%v)", profileDir, entries, err)
	}
	raw, err := os.ReadFile(filepath.Join(profileDir, entries[0].Name(), "app-events.json"))
	if err != nil {
		t.Fatalf("missing app-events.json: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("invalid app-events.json: %v", err)
	}
	ops, ok := doc["operations"].([]any)
	if !ok || len(ops) != 2 {
		t.Fatalf("operations = %#v, want 2 entries", doc["operations"])
	}
	op1 := ops[0].(map[string]any)
	tools := op1["tool_calls"].([]any)
	tc := tools[0].(map[string]any)
	if tc["agent_id"] != "browser-worker" || tc["parent_call_id"] != "c0" || int64(tc["called_at_unix_ms"].(float64)) != 1764600000084 || int64(tc["returned_at_unix_ms"].(float64)) != 1764600000138 {
		t.Fatalf("unexpected tool_call causality/timestamps: %#v", tc)
	}
	if op1["context_kind"] != "meta" || op1["room_id"] != "room_alpha_01" {
		t.Fatalf("unexpected op1 context/room: %#v", op1)
	}
	op2 := ops[1].(map[string]any)
	if op2["context_kind"] != "alter_ego" || op2["room_id"] != "room_alpha_01" || op2["task_id"] != "task_web_audit_04" {
		t.Fatalf("unexpected op2 context/room/task: %#v", op2)
	}
	if op2["parent_agent_id"] != "room-coordinator" || op2["parent_operation_id"] != "op-1" {
		t.Fatalf("op2 parent links = (%v, %v), want (room-coordinator, op-1)", op2["parent_agent_id"], op2["parent_operation_id"])
	}
}
