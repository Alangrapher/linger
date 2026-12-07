package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

const (
	defaultProfileSampleMs = 10
	minProfileSampleMs     = 5
	maxProfileSampleMs     = 250
	profilerStartTimeout   = 15 * time.Second
	profilerStopTimeout    = 480 * time.Second
	profilerCloseTimeout   = 15 * time.Second
)

// ProfileConfig holds developer profiler controls read from the daemon environment.
type ProfileConfig struct {
	Enabled        bool
	NsysEnabled    bool
	CPUStacks      bool
	ProfileDir     string
	ExportFormats  string
	CUDAGraphTrace string
	NsysBin        string
	SampleMs       int
}

// ReadProfileConfig parses LOCALMODELS_PROFILE* environment variables using the
// provided environment snapshot and falls back to stateDir/profiles when unset.
// On this dedicated profiling branch, zero-injection profiling (daemon + Win32/NVML
// + PolyStrata /v1/trace) is enabled by default unless explicitly disabled via
// LOCALMODELS_PROFILE=0|false|no|off, while nsys injection is opt-in via
// LOCALMODELS_PROFILE_NSYS=1.
func ReadProfileConfig(env map[string]string, stateDir string) ProfileConfig {
	rawEnabled := strings.ToLower(strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE")))
	enabled := rawEnabled != "0" && rawEnabled != "false" && rawEnabled != "no" && rawEnabled != "off"

	rawNsys := strings.ToLower(strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_NSYS")))
	nsysEnabled := rawNsys == "1" || rawNsys == "true" || rawNsys == "yes" || rawNsys == "on"

	rawCPUStacks := strings.ToLower(strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_CPU_STACKS")))
	cpuStacks := rawCPUStacks != "0" && rawCPUStacks != "false" && rawCPUStacks != "no" && rawCPUStacks != "off"

	profileDir := strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_DIR"))
	if profileDir == "" {
		base := strings.TrimSpace(stateDir)
		if base == "" {
			base = filepath.Join(os.TempDir(), "localmodels")
		}
		profileDir = filepath.Join(base, "profiles")
	}

	exports := strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_EXPORT"))
	if exports == "" {
		exports = "html,perfetto,speedscope"
	}

	graphTrace := strings.ToLower(strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_CUDA_GRAPH")))
	if graphTrace != "node" && graphTrace != "graph" {
		graphTrace = "graph"
	}

	sampleMs := defaultProfileSampleMs
	if rawSample := strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_SAMPLE_MS")); rawSample != "" {
		if parsed, err := strconv.Atoi(rawSample); err == nil {
			sampleMs = max(minProfileSampleMs, min(maxProfileSampleMs, parsed))
		}
	}

	return ProfileConfig{
		Enabled:        enabled,
		NsysEnabled:    nsysEnabled,
		CPUStacks:      cpuStacks,
		ProfileDir:     profileDir,
		ExportFormats:  exports,
		CUDAGraphTrace: graphTrace,
		NsysBin:        strings.TrimSpace(lookupEnvFold(env, "LOCALMODELS_PROFILE_NSYS_BIN")),
		SampleMs:       sampleMs,
	}
}

func lookupEnvFold(env map[string]string, target string) string {
	if env == nil {
		return ""
	}
	if val, ok := env[target]; ok {
		return val
	}
	for k, v := range env {
		if strings.EqualFold(k, target) {
			return v
		}
	}
	return ""
}

// OperationProfileStart describes an admitted Operation for capture correlation.
type OperationProfileStart struct {
	OperationID         string
	AgentID             string
	AgentRole           string
	ContextKind         string
	RoomID              string
	TaskID              string
	DocumentID          string
	ThreadName          string
	OperationKind       string
	ExecutionContextKey string
	Provider            string
	Model               string
	StartedAtUnixMs     int64
}

// PrepareProfileTimings records Daemon preparation durations for an Operation.
type PrepareProfileTimings struct {
	MCPProxiesMs   int64
	ModelGatewayMs int64
	LocalModelMs   int64
	CompactWaitMs  int64
	ProviderJoinMs int64
	StartMs        int64
}

// ProfilerOptions configures a developer Profiler instance.
type ProfilerOptions struct {
	Tool        *Tool
	ToolHandle  *ToolHandle
	Environment map[string]string
	StateDir    string
	DaemonPID   int
	Now         func() time.Time
	RunCLI      func(ctx context.Context, args []string) ([]byte, error)
}

type capturedModelRequest struct {
	Agent             string `json:"agent"`
	ParentCallID      string `json:"parent_call_id,omitempty"`
	Model             string `json:"model,omitempty"`
	StartedAtUnixMs   int64  `json:"started_at_unix_ms"`
	FirstItemAtUnixMs int64  `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs int64  `json:"responded_at_unix_ms"`
	UsageInput        int64  `json:"usage_input,omitempty"`
	UsageOutput       int64  `json:"usage_output,omitempty"`
}

type capturedToolCall struct {
	CallID           string `json:"call_id"`
	ToolName         string `json:"tool_name"`
	AgentID          string `json:"agent_id"`
	ParentCallID     string `json:"parent_call_id,omitempty"`
	CalledAtUnixMs   int64  `json:"called_at_unix_ms"`
	ReturnedAtUnixMs int64  `json:"returned_at_unix_ms,omitempty"`
	IsError          bool   `json:"is_error,omitempty"`
}

type capturedOperation struct {
	OperationID       string                 `json:"operation_id"`
	AgentID           string                 `json:"agent_id"`
	AgentRole         string                 `json:"agent_role"`
	ContextKind       string                 `json:"context_kind,omitempty"`
	RoomID            string                 `json:"room_id,omitempty"`
	TaskID            string                 `json:"task_id"`
	DocumentID        string                 `json:"document_id,omitempty"`
	ThreadName        string                 `json:"thread_name,omitempty"`
	ParentAgentID     string                 `json:"parent_agent_id,omitempty"`
	ParentOperationID string                 `json:"parent_operation_id,omitempty"`
	OperationKind     string                 `json:"operation_kind"`
	Provider          string                 `json:"provider"`
	Model             string                 `json:"model,omitempty"`
	StartedAtUnixMs   int64                  `json:"started_at_unix_ms"`
	EndedAtUnixMs     int64                  `json:"ended_at_unix_ms,omitempty"`
	TerminalType      string                 `json:"terminal_type,omitempty"`
	TerminalStatus    string                 `json:"terminal_status,omitempty"`
	PrepareTimings    *PrepareProfileTimings `json:"prepare_timings,omitempty"`
	ModelRequests     []capturedModelRequest `json:"model_requests,omitempty"`
	ToolCalls         []*capturedToolCall    `json:"tool_calls,omitempty"`
	openTools         map[string]*capturedToolCall
}

type refcountEvent struct {
	AtUnixMs int64  `json:"at_unix_ms"`
	AgentID  string `json:"agent_id,omitempty"`
	Event    string `json:"event"`
	Detail   string `json:"detail,omitempty"`
}

type activeCapture struct {
	opID        string
	roomID      string
	taskID      string
	captureDir  string
	startedAtMs int64
	model       string
	startDone   chan struct{}
	ops         []*capturedOperation
	opsByID     map[string]*capturedOperation
	refcountLog []refcountEvent
}

// Profiler coordinates refcounted nsys and telemetry captures around active local Operations.
type Profiler struct {
	config      ProfileConfig
	toolHandle  *ToolHandle
	environment map[string]string
	daemonPID   int
	now         func() time.Time
	runCLI      func(ctx context.Context, args []string) ([]byte, error)

	mu        sync.Mutex
	activeOps map[string]*capturedOperation
	capture   *activeCapture
	wg        sync.WaitGroup
}

// NewProfiler returns a configured Profiler, or nil when developer profiling is disabled.
func NewProfiler(opts ProfilerOptions) *Profiler {
	cfg := ReadProfileConfig(opts.Environment, opts.StateDir)
	handle := opts.ToolHandle
	if handle == nil && opts.Tool != nil {
		handle = NewToolHandle(opts.Tool)
	}
	if !cfg.Enabled || (opts.RunCLI == nil && (handle == nil || handle.Current() == nil)) {
		return nil
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	runCLI := opts.RunCLI
	if runCLI == nil {
		env := copyStringMap(opts.Environment)
		runCLI = func(ctx context.Context, args []string) ([]byte, error) {
			tool := handle.Current()
			if tool == nil {
				return nil, errors.New("localmodels tool is not configured")
			}
			cmd := tool.commandArgs(env, args)
			wrapped := exec.CommandContext(ctx, cmd.Path, cmd.Args[1:]...)
			wrapped.Dir = cmd.Dir
			wrapped.Env = cmd.Env
			process.HideWindow(wrapped)
			return wrapped.CombinedOutput()
		}
	}
	return &Profiler{
		config:      cfg,
		toolHandle:  handle,
		environment: copyStringMap(opts.Environment),
		daemonPID:   opts.DaemonPID,
		now:         nowFn,
		runCLI:      runCLI,
		activeOps:   make(map[string]*capturedOperation),
	}
}

// Config returns the active ProfileConfig read from the environment.
func (p *Profiler) Config() ProfileConfig {
	return p.config
}

// BeginOperation registers an admitted Operation and starts capture when active refcount transitions 0 -> 1.
func (p *Profiler) BeginOperation(start OperationProfileStart) {
	if p == nil || start.OperationID == "" {
		return
	}
	nowMs := start.StartedAtUnixMs
	if nowMs <= 0 {
		nowMs = p.now().UnixMilli()
	}
	agentID := strings.TrimSpace(start.AgentID)
	if agentID == "" {
		agentID = "room-coordinator"
	}
	contextKind, roomID, taskID, documentID := parseExecutionContext(start)
	role := inferAgentRole(start.AgentRole, contextKind, start.OperationKind, agentID)

	var toStart *activeCapture
	p.mu.Lock()
	if _, exists := p.activeOps[start.OperationID]; exists {
		p.mu.Unlock()
		return
	}
	op := &capturedOperation{
		OperationID:     start.OperationID,
		AgentID:         agentID,
		AgentRole:       role,
		ContextKind:     contextKind,
		RoomID:          roomID,
		TaskID:          taskID,
		DocumentID:      documentID,
		ThreadName:      strings.TrimSpace(start.ThreadName),
		OperationKind:   start.OperationKind,
		Provider:        start.Provider,
		Model:           start.Model,
		StartedAtUnixMs: nowMs,
		openTools:       make(map[string]*capturedToolCall),
	}
	p.activeOps[start.OperationID] = op

	if p.capture == nil {
		dirName := fmt.Sprintf(
			"op_%s_%s",
			p.now().UTC().Format("20060102T150405Z"),
			sanitizeSegment(start.OperationID, 8),
		)
		capDir := filepath.Join(p.config.ProfileDir, dirName)
		capObj := &activeCapture{
			opID:        start.OperationID,
			roomID:      roomID,
			taskID:      taskID,
			captureDir:  capDir,
			startedAtMs: nowMs,
			model:       start.Model,
			startDone:   make(chan struct{}),
			opsByID:     make(map[string]*capturedOperation),
		}
		capObj.refcountLog = append(capObj.refcountLog, refcountEvent{
			AtUnixMs: nowMs,
			AgentID:  agentID,
			Event:    "operation.start (0->1)",
			Detail:   start.OperationID,
		})
		p.capture = capObj
		toStart = capObj
	} else {
		if p.capture.roomID == "" && roomID != "" {
			p.capture.roomID = roomID
		}
		if contextKind == "alter_ego" && roomID != "" {
			for _, existing := range p.capture.ops {
				if existing.ContextKind == "meta" && existing.RoomID == roomID {
					op.ParentOperationID = existing.OperationID
					op.ParentAgentID = existing.AgentID
					break
				}
			}
		}
		if op.ParentAgentID == "" && role == "subagent" && len(p.capture.ops) > 0 {
			for _, existing := range p.capture.ops {
				if existing.AgentID != "" && existing.AgentID != agentID {
					op.ParentOperationID = existing.OperationID
					op.ParentAgentID = existing.AgentID
					break
				}
			}
		}
		p.capture.refcountLog = append(p.capture.refcountLog, refcountEvent{
			AtUnixMs: nowMs,
			AgentID:  agentID,
			Event:    fmt.Sprintf("operation.join (%d->%d)", len(p.activeOps)-1, len(p.activeOps)),
			Detail:   start.OperationID,
		})
	}
	p.capture.ops = append(p.capture.ops, op)
	p.capture.opsByID[op.OperationID] = op
	p.mu.Unlock()

	if toStart != nil {
		if p.config.NsysEnabled {
			// Attach nsys synchronously before returning so CUDA collection attaches on an
			// idle GPU instead of racing with the first prefill or expert upload kernels.
			p.startCapture(toStart)
			close(toStart.startDone)
		} else {
			p.wg.Add(1)
			go func() {
				defer p.wg.Done()
				defer close(toStart.startDone)
				p.startCapture(toStart)
			}()
		}
	}
}

// RecordPrepareTimings stores Daemon prepare stage latencies on the active captured Operation.
func (p *Profiler) RecordPrepareTimings(operationID string, timings PrepareProfileTimings) {
	if p == nil || operationID == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.capture == nil {
		return
	}
	if op, ok := p.capture.opsByID[operationID]; ok {
		copyTimings := timings
		op.PrepareTimings = &copyTimings
	}
}

// ObserveEvent records model requests and tool call timings emitted during an Operation.
func (p *Profiler) ObserveEvent(operationID, agentID string, event protocol.Event) {
	if p == nil || operationID == "" || event.Type != protocol.EventOperationEvent || len(event.Payload) == 0 {
		return
	}
	var base struct {
		Type           string `json:"type"`
		Model          string `json:"model"`
		StartedUnixMs  int64  `json:"started_at_unix_ms"`
		FirstUnixMs    int64  `json:"first_item_at_unix_ms"`
		RespUnixMs     int64  `json:"responded_at_unix_ms"`
		ObservedUnixMs int64  `json:"observed_at_unix_ms"`
		CallID         string `json:"call_id"`
		ToolName       string `json:"tool_name"`
		IsError        bool   `json:"is_error"`
		Agent          *struct {
			ID           string `json:"id"`
			ParentCallID string `json:"parent_call_id"`
		} `json:"agent"`
		Usage *struct {
			Input  int64 `json:"input"`
			Output int64 `json:"output"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(event.Payload, &base); err != nil {
		return
	}
	obsMs := base.ObservedUnixMs
	if obsMs <= 0 {
		obsMs = event.SentAt.UnixMilli()
	}
	if obsMs <= 0 {
		obsMs = p.now().UnixMilli()
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.capture == nil {
		return
	}
	op, ok := p.capture.opsByID[operationID]
	if !ok {
		return
	}
	resolvedAgent := strings.TrimSpace(agentID)
	if resolvedAgent == "" {
		resolvedAgent = op.AgentID
	}
	ag := resolvedAgent
	parentCallID := ""
	if base.Agent != nil {
		if id := strings.TrimSpace(base.Agent.ID); id != "" {
			ag = id
		}
		parentCallID = strings.TrimSpace(base.Agent.ParentCallID)
	}
	switch base.Type {
	case "model.responded":
		req := capturedModelRequest{
			Agent:             ag,
			ParentCallID:      parentCallID,
			Model:             base.Model,
			StartedAtUnixMs:   base.StartedUnixMs,
			FirstItemAtUnixMs: base.FirstUnixMs,
			RespondedAtUnixMs: base.RespUnixMs,
		}
		if base.Usage != nil {
			req.UsageInput = base.Usage.Input
			req.UsageOutput = base.Usage.Output
		}
		if req.Model == "" {
			req.Model = op.Model
		}
		op.ModelRequests = append(op.ModelRequests, req)
	case "tool.called":
		if base.CallID != "" {
			call := &capturedToolCall{
				CallID:         base.CallID,
				ToolName:       base.ToolName,
				AgentID:        ag,
				ParentCallID:   parentCallID,
				CalledAtUnixMs: obsMs,
			}
			op.openTools[base.CallID] = call
			op.ToolCalls = append(op.ToolCalls, call)
		}
	case "tool.returned":
		if call, exists := op.openTools[base.CallID]; exists {
			call.ReturnedAtUnixMs = obsMs
			call.IsError = base.IsError
			delete(op.openTools, base.CallID)
		} else {
			op.ToolCalls = append(op.ToolCalls, &capturedToolCall{
				CallID:           base.CallID,
				ToolName:         base.ToolName,
				AgentID:          ag,
				ParentCallID:     parentCallID,
				CalledAtUnixMs:   obsMs,
				ReturnedAtUnixMs: obsMs,
				IsError:          base.IsError,
			})
		}
	}
}

// EndOperation marks an Operation complete and flushes exports when refcount reaches 0.
func (p *Profiler) EndOperation(operationID, terminalType, status string) {
	if p == nil || operationID == "" {
		return
	}
	nowMs := p.now().UnixMilli()
	var finishedCapture *activeCapture

	p.mu.Lock()
	op, exists := p.activeOps[operationID]
	if !exists {
		p.mu.Unlock()
		return
	}
	delete(p.activeOps, operationID)
	op.EndedAtUnixMs = nowMs
	op.TerminalType = terminalType
	op.TerminalStatus = status
	remaining := len(p.activeOps)
	if p.capture != nil {
		eventLabel := fmt.Sprintf("operation.leave (%d->%d)", remaining+1, remaining)
		if remaining == 0 {
			eventLabel = "operation.stop (1->0)"
		}
		p.capture.refcountLog = append(p.capture.refcountLog, refcountEvent{
			AtUnixMs: nowMs,
			AgentID:  op.AgentID,
			Event:    eventLabel,
			Detail:   operationID,
		})
		if remaining == 0 {
			finishedCapture = p.capture
			p.capture = nil
		}
	}
	p.mu.Unlock()

	if finishedCapture != nil {
		p.wg.Add(1)
		go func() {
			defer p.wg.Done()
			<-finishedCapture.startDone
			p.stopAndExportCapture(finishedCapture)
		}()
	}
}

// Close waits up to the bounded timeout for any pending capture exports to settle.
func (p *Profiler) Close() {
	if p == nil {
		return
	}
	done := make(chan struct{})
	go func() {
		p.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(profilerCloseTimeout):
		slog.Warn("runner.profiler.close_timeout")
	}
}

func (p *Profiler) baseDirectory() string {
	if p == nil || p.toolHandle == nil {
		return ""
	}
	if tool := p.toolHandle.Current(); tool != nil {
		return tool.BaseDirectory
	}
	return ""
}

func (p *Profiler) startCapture(capObj *activeCapture) {
	if err := os.MkdirAll(capObj.captureDir, 0o700); err != nil {
		slog.Warn("runner.profiler.start_failed", "operation_id", capObj.opID, "error", err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), profilerStartTimeout)
	defer cancel()
	args := []string{
		"-P", "-s", "-m", "localmodels", "profile", "start",
		"--capture-dir", capObj.captureDir,
		"--base-dir", p.baseDirectory(),
		"--daemon-pid", strconv.Itoa(p.daemonPID),
		"--json",
	}
	out, err := p.runCLI(ctx, args)
	if err != nil {
		slog.Warn("runner.profiler.start_failed", "operation_id", capObj.opID, "capture_dir", capObj.captureDir, "error", err, "output", string(out))
		return
	}
	slog.Info("runner.profiler.started", "operation_id", capObj.opID, "capture_dir", capObj.captureDir)
}

func (p *Profiler) stopAndExportCapture(capObj *activeCapture) {
	appEventsPath := filepath.Join(capObj.captureDir, "app-events.json")
	payload := map[string]any{
		"schema":             "localmodels.profiler-app-events/v1",
		"op_id":              capObj.opID,
		"room_id":            capObj.roomID,
		"task_id":            capObj.taskID,
		"model":              capObj.model,
		"started_at_unix_ms": capObj.startedAtMs,
		"pids":               map[string]int{"daemon": p.daemonPID},
		"operations":         capObj.ops,
		"refcount_events":    capObj.refcountLog,
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		slog.Warn("runner.profiler.export_failed", "operation_id", capObj.opID, "error", err)
		return
	}
	if err := os.MkdirAll(capObj.captureDir, 0o700); err != nil {
		slog.Warn("runner.profiler.export_failed", "operation_id", capObj.opID, "error", err)
		return
	}
	if err := os.WriteFile(appEventsPath, encoded, 0o600); err != nil {
		slog.Warn("runner.profiler.export_failed", "operation_id", capObj.opID, "error", err)
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), profilerStopTimeout)
	defer cancel()
	args := []string{
		"-P", "-s", "-m", "localmodels", "profile", "stop",
		"--capture-dir", capObj.captureDir,
		"--base-dir", p.baseDirectory(),
		"--app-events", appEventsPath,
		"--formats", p.config.ExportFormats,
		"--json",
	}
	out, err := p.runCLI(ctx, args)
	if err != nil {
		slog.Warn("runner.profiler.export_failed", "operation_id", capObj.opID, "capture_dir", capObj.captureDir, "error", err, "output", string(out))
		return
	}
	var manifest struct {
		Outputs map[string]string `json:"outputs"`
	}
	_ = json.Unmarshal(out, &manifest)
	slog.Info("runner.profiler.exported",
		"operation_id", capObj.opID,
		"capture_dir", capObj.captureDir,
		"html", manifest.Outputs["html"],
		"perfetto", manifest.Outputs["perfetto"],
		"speedscope", manifest.Outputs["speedscope"],
		"nsys_rep", manifest.Outputs["nsys_rep"],
	)
}

func parseExecutionContext(start OperationProfileStart) (contextKind, roomID, taskID, documentID string) {
	contextKind = strings.TrimSpace(start.ContextKind)
	roomID = strings.TrimSpace(start.RoomID)
	taskID = strings.TrimSpace(start.TaskID)
	documentID = strings.TrimSpace(start.DocumentID)

	raw := strings.TrimSpace(start.ExecutionContextKey)
	if strings.HasPrefix(raw, "[") {
		var parts []string
		if json.Unmarshal([]byte(raw), &parts) == nil && len(parts) > 0 {
			switch parts[0] {
			case "meta":
				if contextKind == "" {
					contextKind = "meta"
				}
				if len(parts) >= 4 && parts[2] == "room" && roomID == "" {
					roomID = strings.TrimSpace(parts[3])
				} else if len(parts) >= 3 && taskID == "" {
					taskID = strings.TrimSpace(parts[len(parts)-1])
				}
			case "alter_ego":
				if contextKind == "" {
					contextKind = "alter_ego"
				}
				if len(parts) >= 3 && taskID == "" {
					taskID = strings.TrimSpace(parts[2])
				}
			case "document":
				if contextKind == "" {
					contextKind = "document"
				}
				if len(parts) >= 3 && documentID == "" {
					documentID = strings.TrimSpace(parts[2])
				}
			}
		}
	}
	if taskID == "" {
		switch {
		case documentID != "":
			taskID = "doc:" + documentID
		case roomID != "":
			taskID = "room:" + roomID
		case raw != "":
			taskID = sanitizeSegment(raw, 40)
		default:
			taskID = "op-" + sanitizeSegment(start.OperationID, 12)
		}
	}
	return contextKind, roomID, taskID, documentID
}

func inferAgentRole(explicit, contextKind, kind, agentID string) string {
	switch strings.ToLower(strings.TrimSpace(explicit)) {
	case "main", "subagent", "bg":
		return strings.ToLower(strings.TrimSpace(explicit))
	}
	switch contextKind {
	case "meta":
		return "main"
	case "alter_ego", "document":
		return "subagent"
	case "model_invoke":
		return "bg"
	}
	lower := strings.ToLower(agentID)
	if strings.Contains(lower, "memory") || strings.Contains(lower, "bg") {
		return "bg"
	}
	if strings.Contains(kind, "subagent") {
		return "subagent"
	}
	return "main"
}

func sanitizeSegment(raw string, limit int) string {
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
			if b.Len() >= limit {
				break
			}
		}
	}
	if b.Len() == 0 {
		return "capture"
	}
	return b.String()
}

func copyStringMap(src map[string]string) map[string]string {
	dst := make(map[string]string, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}
