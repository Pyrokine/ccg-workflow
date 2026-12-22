package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// resolvePostMessageDelay returns the delay duration after receiving agent_message
// before terminating the backend process. This delay allows the backend to send
// completion events (turn.completed/thread.completed) which may arrive after the message.
// Default: 5 seconds (increased from 1s to fix Windows Codex completion detection)
// Lite mode: 1 second (faster response)
// Override via CODEAGENT_POST_MESSAGE_DELAY environment variable (in seconds)
func resolvePostMessageDelay() time.Duration {
	// Lite mode uses faster delay
	if liteMode {
		return 1 * time.Second
	}

	raw := strings.TrimSpace(os.Getenv("CODEAGENT_POST_MESSAGE_DELAY"))
	if raw == "" {
		return 5 * time.Second // Default: 5 seconds
	}

	value, err := strconv.Atoi(raw)
	if err != nil || value < 0 {
		logWarn(fmt.Sprintf("Invalid CODEAGENT_POST_MESSAGE_DELAY=%q, falling back to 5s", raw))
		return 5 * time.Second
	}

	if value > 60 {
		logWarn(fmt.Sprintf("CODEAGENT_POST_MESSAGE_DELAY=%d exceeds 60s, capping at 60s", value))
		return 60 * time.Second
	}

	return time.Duration(value) * time.Second
}

// commandRunner abstracts exec.Cmd for testability
type commandRunner interface {
	Start() error
	Wait() error
	StdoutPipe() (io.ReadCloser, error)
	StdinPipe() (io.WriteCloser, error)
	SetStderr(io.Writer)
	SetDir(string)
	SetEnv(env map[string]string)
	Process() processHandle
}

// processHandle abstracts os.Process for testability
type processHandle interface {
	Pid() int
	Kill() error
	Signal(os.Signal) error
}

type stdoutPipe struct {
	file     *os.File
	draining atomic.Bool
}

func (p *stdoutPipe) Read(data []byte) (int, error) {
	if p.draining.Load() {
		if err := p.file.SetReadDeadline(time.Now().Add(stdoutDrainTimeout)); err != nil {
			return 0, err
		}
	}
	return p.file.Read(data)
}

func (p *stdoutPipe) Close() error {
	return p.file.Close()
}

func (p *stdoutPipe) drain() error {
	p.draining.Store(true)
	return p.file.SetReadDeadline(time.Now().Add(stdoutDrainTimeout))
}

// realCmd implements commandRunner using exec.Cmd
type realCmd struct {
	cmd          *exec.Cmd
	stdoutWriter *os.File
}

func (r *realCmd) Start() error {
	if r.cmd == nil {
		return errors.New("command is nil")
	}
	isolateProcessGroup(r.cmd)
	err := r.cmd.Start()
	if r.stdoutWriter != nil {
		if closeErr := r.stdoutWriter.Close(); closeErr != nil {
			logWarn("Close parent stdout writer failed: " + closeErr.Error())
		}
		r.stdoutWriter = nil
	}
	return err
}

func (r *realCmd) Wait() error {
	if r.cmd == nil {
		return errors.New("command is nil")
	}
	return r.cmd.Wait()
}

func (r *realCmd) StdoutPipe() (io.ReadCloser, error) {
	if r.cmd == nil {
		return nil, errors.New("command is nil")
	}
	if r.cmd.Stdout != nil {
		return nil, errors.New("stdout is already configured")
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	// 读取端由执行器负责排空和关闭，避免 Cmd.Wait 提前关闭它
	r.cmd.Stdout = writer
	r.stdoutWriter = writer
	if err := reader.SetReadDeadline(time.Time{}); err != nil {
		logWarn("Stdout read deadlines unavailable; using bounded drain: " + err.Error())
		return reader, nil
	}
	return &stdoutPipe{file: reader}, nil
}

func (r *realCmd) StdinPipe() (io.WriteCloser, error) {
	if r.cmd == nil {
		return nil, errors.New("command is nil")
	}
	return r.cmd.StdinPipe()
}

func (r *realCmd) SetStderr(w io.Writer) {
	if r.cmd != nil {
		r.cmd.Stderr = w
	}
}

func (r *realCmd) SetDir(dir string) {
	if r.cmd != nil {
		r.cmd.Dir = dir
	}
}

func (r *realCmd) SetEnv(env map[string]string) {
	if r == nil || r.cmd == nil || len(env) == 0 {
		return
	}

	merged := make(map[string]string, len(env)+len(os.Environ()))
	for _, kv := range os.Environ() {
		if kv == "" {
			continue
		}
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		merged[kv[:idx]] = kv[idx+1:]
	}
	for _, kv := range r.cmd.Env {
		if kv == "" {
			continue
		}
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		merged[kv[:idx]] = kv[idx+1:]
	}
	for k, v := range env {
		if strings.TrimSpace(k) == "" {
			continue
		}
		merged[k] = v
	}

	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+merged[k])
	}
	r.cmd.Env = out
}

func (r *realCmd) Process() processHandle {
	if r == nil || r.cmd == nil || r.cmd.Process == nil {
		return nil
	}
	return &realProcess{proc: r.cmd.Process}
}

// realProcess implements processHandle using os.Process
type realProcess struct {
	proc *os.Process
}

func (p *realProcess) Pid() int {
	if p == nil || p.proc == nil {
		return 0
	}
	return p.proc.Pid
}

func (p *realProcess) Kill() error {
	if p == nil || p.proc == nil {
		return nil
	}
	return p.proc.Kill()
}

func (p *realProcess) Signal(sig os.Signal) error {
	if p == nil || p.proc == nil {
		return nil
	}
	return p.proc.Signal(sig)
}

// newCommandRunner creates a new commandRunner (test hook injection point)
var newCommandRunner = func(ctx context.Context, name string, args ...string) commandRunner {
	return &realCmd{cmd: commandContext(ctx, name, args...)}
}

var runAntigravityPTYRetryFn = runAntigravityPTYRetry
var ansiEscapePattern = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|][^\x07]*(?:\x07|\x1b\\))`)

type parseResult struct {
	message  string
	threadID string
	failure  string
}

type taskLoggerContextKey struct{}

func withTaskLogger(ctx context.Context, logger *fileLogger) context.Context {
	if ctx == nil || logger == nil {
		return ctx
	}
	return context.WithValue(ctx, taskLoggerContextKey{}, logger)
}

func taskLoggerFromContext(ctx context.Context) *fileLogger {
	if ctx == nil {
		return nil
	}
	logger, _ := ctx.Value(taskLoggerContextKey{}).(*fileLogger)
	return logger
}

type taskLoggerHandle struct {
	logger  *fileLogger
	path    string
	shared  bool
	closeFn func()
}

func newTaskLoggerHandle(taskID string) taskLoggerHandle {
	taskLogger, err := newLoggerWithSuffix(taskID)
	if err == nil {
		return taskLoggerHandle{
			logger:  taskLogger,
			path:    taskLogger.logPath(),
			closeFn: func() { _ = taskLogger.Close() },
		}
	}

	msg := fmt.Sprintf("Failed to create task logger for %s: %v, using main logger", taskID, err)
	mainLogger := activeLogger()
	if mainLogger != nil {
		logWarn(msg)
		return taskLoggerHandle{
			logger: mainLogger,
			path:   mainLogger.logPath(),
			shared: true,
		}
	}

	if _, err := fmt.Fprintln(os.Stderr, msg); err != nil {
		logWarn("I/O operation failed: " + err.Error())
	}
	return taskLoggerHandle{}
}

// defaultRunCodexTaskFn is the default implementation of runCodexTaskFn (exposed for test reset)
func defaultRunCodexTaskFn(task taskSpec, timeout int) taskResult {
	if task.WorkDir == "" {
		task.WorkDir = defaultWorkdir
	}
	if task.Mode == "" {
		task.Mode = "new"
	}
	if task.UseStdin || shouldUseStdin(task.Task, false) {
		task.UseStdin = true
	}

	backendName := task.Backend
	if backendName == "" {
		backendName = defaultBackendName
	}

	backend, err := selectBackendFn(backendName)
	if err != nil {
		return taskResult{TaskID: task.ID, ExitCode: 1, Error: err.Error()}
	}
	task.Backend = backend.Name()

	parentCtx := task.Context
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	return runCodexTaskWithContext(parentCtx, task, backend, nil, false, true, timeout)
}

var runCodexTaskFn = defaultRunCodexTaskFn

func topologicalSort(tasks []taskSpec) ([][]taskSpec, error) {
	idToTask := make(map[string]taskSpec, len(tasks))
	indegree := make(map[string]int, len(tasks))
	adj := make(map[string][]string, len(tasks))

	for _, task := range tasks {
		idToTask[task.ID] = task
		indegree[task.ID] = 0
	}

	for _, task := range tasks {
		for _, dep := range task.Dependencies {
			if _, ok := idToTask[dep]; !ok {
				return nil, fmt.Errorf("dependency %q not found for task %q", dep, task.ID)
			}
			indegree[task.ID]++
			adj[dep] = append(adj[dep], task.ID)
		}
	}

	queue := make([]string, 0, len(tasks))
	for _, task := range tasks {
		if indegree[task.ID] == 0 {
			queue = append(queue, task.ID)
		}
	}

	layers := make([][]taskSpec, 0)
	processed := 0

	for len(queue) > 0 {
		current := queue
		queue = nil
		layer := make([]taskSpec, len(current))
		for i, id := range current {
			layer[i] = idToTask[id]
			processed++
		}
		layers = append(layers, layer)

		next := make([]string, 0)
		for _, id := range current {
			for _, neighbor := range adj[id] {
				indegree[neighbor]--
				if indegree[neighbor] == 0 {
					next = append(next, neighbor)
				}
			}
		}
		queue = append(queue, next...)
	}

	if processed != len(tasks) {
		cycleIDs := make([]string, 0)
		for id, deg := range indegree {
			if deg > 0 {
				cycleIDs = append(cycleIDs, id)
			}
		}
		sort.Strings(cycleIDs)
		return nil, fmt.Errorf("cycle detected involving tasks: %s", strings.Join(cycleIDs, ","))
	}

	return layers, nil
}

func executeConcurrent(layers [][]taskSpec, timeout int) []taskResult {
	maxWorkers := resolveMaxParallelWorkers()
	return executeConcurrentWithContext(context.Background(), layers, timeout, maxWorkers)
}

func executeConcurrentWithContext(
	parentCtx context.Context,
	layers [][]taskSpec,
	timeout int,
	maxWorkers int,
) []taskResult {
	totalTasks := 0
	for _, layer := range layers {
		totalTasks += len(layer)
	}

	results := make([]taskResult, 0, totalTasks)
	failed := make(map[string]taskResult, totalTasks)
	type taskCompletion struct {
		index  int
		result taskResult
	}
	resultsCh := make(chan taskCompletion, totalTasks)

	var startPrintMu sync.Mutex
	bannerPrinted := false

	printTaskStart := func(taskID, logPath string, shared bool) {
		if logPath == "" {
			return
		}
		startPrintMu.Lock()
		if !bannerPrinted {
			if _, err := fmt.Fprintln(os.Stderr, "=== Starting Parallel Execution ==="); err != nil {
				logWarn("I/O operation failed: " + err.Error())
			}
			bannerPrinted = true
		}
		label := "Log"
		if shared {
			label = "Log (shared)"
		}
		if _, err := fmt.Fprintf(os.Stderr, "Task %s: %s: %s\n", taskID, label, logPath); err != nil {
			logWarn("I/O operation failed: " + err.Error())
		}
		startPrintMu.Unlock()
	}

	ctx := parentCtx
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	workerLimit := max(maxWorkers, 0)

	logConcurrencyPlanning(workerLimit, totalTasks)

	tasks := make([]taskSpec, 0, totalTasks)
	taskLayers := make([]int, 0, totalTasks)
	taskIndices := make(map[string]int, totalTasks)
	remaining := make([]int, totalTasks)
	dependents := make([][]int, totalTasks)
	var previousLayer []int
	for layerIndex, layer := range layers {
		currentLayer := make([]int, 0, len(layer))
		for _, task := range layer {
			index := len(tasks)
			tasks = append(tasks, task)
			taskLayers = append(taskLayers, layerIndex)
			currentLayer = append(currentLayer, index)
			if len(task.Dependencies) == 0 {
				// Direct layered callers may express ordering without dependency IDs.
				remaining[index] = len(previousLayer)
				for _, dependency := range previousLayer {
					dependents[dependency] = append(dependents[dependency], index)
				}
			} else {
				for _, dependency := range task.Dependencies {
					if dependencyIndex, ok := taskIndices[dependency]; ok {
						remaining[index]++
						dependents[dependencyIndex] = append(dependents[dependencyIndex], index)
					}
				}
			}
		}
		for _, index := range currentLayer {
			taskIndices[tasks[index].ID] = index
		}
		if len(currentLayer) > 0 {
			previousLayer = currentLayer
		}
	}

	ready := make([]int, 0, totalTasks)
	for index, count := range remaining {
		if count == 0 {
			ready = append(ready, index)
		}
	}
	started := make([]bool, totalTasks)
	unstartedResults := make(map[int]taskResult)
	layerResults := make([][]taskResult, len(layers))
	completeTask := func(index int, res taskResult) {
		if started[index] {
			layer := taskLayers[index]
			layerResults[layer] = append(layerResults[layer], res)
		} else {
			unstartedResults[index] = res
		}
		if res.ExitCode != 0 || res.Error != "" {
			failed[tasks[index].ID] = res
		}
		for _, dependent := range dependents[index] {
			remaining[dependent]--
			if remaining[dependent] == 0 {
				ready = append(ready, dependent)
			}
		}
	}

	var activeWorkers atomic.Int64
	var wg sync.WaitGroup
	running, completed := 0, 0
	for completed < totalTasks {
		for len(ready) > 0 {
			index := ready[0]
			task := tasks[index]
			if skip, reason := shouldSkipTask(task, failed); skip {
				ready = ready[1:]
				completeTask(index, taskResult{TaskID: task.ID, ExitCode: 1, Error: reason})
				completed++
				continue
			}
			if ctx.Err() != nil {
				ready = ready[1:]
				completeTask(index, cancelledTaskResult(task.ID, ctx))
				completed++
				continue
			}
			if workerLimit > 0 && running >= workerLimit {
				break
			}
			ready = ready[1:]
			started[index] = true
			running++
			wg.Add(1)
			go func(ts taskSpec) {
				defer wg.Done()
				var taskLogPath string
				handle := taskLoggerHandle{}
				res := taskResult{TaskID: ts.ID}
				defer func() {
					if r := recover(); r != nil {
						res = taskResult{
							TaskID: ts.ID, ExitCode: 1, Error: fmt.Sprintf("panic: %v", r), LogPath: taskLogPath,
							sharedLog: handle.shared,
						}
					}
					// Publish completion after task logs and worker accounting are finalized.
					resultsCh <- taskCompletion{index: index, result: res}
				}()

				if ctx.Err() != nil {
					res = cancelledTaskResult(ts.ID, ctx)
					return
				}

				current := activeWorkers.Add(1)
				logConcurrencyState("start", ts.ID, int(current), workerLimit)
				defer func() {
					after := activeWorkers.Add(-1)
					logConcurrencyState("done", ts.ID, int(after), workerLimit)
				}()

				handle = newTaskLoggerHandle(ts.ID)
				taskLogPath = handle.path
				if handle.closeFn != nil {
					defer handle.closeFn()
				}

				taskCtx := ctx
				if handle.logger != nil {
					taskCtx = withTaskLogger(ctx, handle.logger)
				}
				ts.Context = taskCtx

				printTaskStart(ts.ID, taskLogPath, handle.shared)

				res = runCodexTaskFn(ts, timeout)
				if taskLogPath != "" {
					if res.LogPath == "" ||
						(handle.shared && handle.logger != nil && res.LogPath == handle.logger.logPath()) {
						res.LogPath = taskLogPath
					}
				}
				// 只有当最终的 LogPath 确实是共享 logger 的路径时才标记为 shared
				if handle.shared && handle.logger != nil && res.LogPath == handle.logger.logPath() {
					res.sharedLog = true
				}
			}(task)
		}

		if running > 0 {
			completion := <-resultsCh
			running--
			completeTask(completion.index, completion.result)
			completed++
		}
	}
	wg.Wait()

	index := 0
	for layerIndex, layer := range layers {
		for range layer {
			if res, ok := unstartedResults[index]; ok {
				results = append(results, res)
			}
			index++
		}
		results = append(results, layerResults[layerIndex]...)
	}
	return results
}

func cancelledTaskResult(taskID string, ctx context.Context) taskResult {
	exitCode := 130
	msg := "execution cancelled"
	if ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		exitCode = 124
		msg = "execution timeout"
	}
	return taskResult{TaskID: taskID, ExitCode: exitCode, Error: msg}
}

func shouldSkipTask(task taskSpec, failed map[string]taskResult) (bool, string) {
	if len(task.Dependencies) == 0 {
		return false, ""
	}

	var blocked []string
	for _, dep := range task.Dependencies {
		if _, ok := failed[dep]; ok {
			blocked = append(blocked, dep)
		}
	}

	if len(blocked) == 0 {
		return false, ""
	}

	return true, fmt.Sprintf("skipped due to failed dependencies: %s", strings.Join(blocked, ","))
}

// getStatusSymbols returns status symbols based on ASCII mode.
func getStatusSymbols() (success, warning, failed string) {
	if os.Getenv("CODEAGENT_ASCII_MODE") == "true" {
		return "PASS", "WARN", "FAIL"
	}
	return "✓", "⚠️", "✗"
}

func generateFinalOutput(results []taskResult) string {
	return generateFinalOutputWithMode(results, true) // default to summary mode
}

// generateFinalOutputWithMode generates output based on mode
// summaryOnly=true: structured report - every token has value
// summaryOnly=false: full output with complete messages (legacy behavior)
func generateFinalOutputWithMode(results []taskResult, summaryOnly bool) string {
	var sb strings.Builder
	successSymbol, warningSymbol, failedSymbol := getStatusSymbols()

	reportCoverageTarget := defaultCoverageTarget
	for _, res := range results {
		if res.CoverageTarget > 0 {
			reportCoverageTarget = res.CoverageTarget
			break
		}
	}

	// Count results by status
	success := 0
	failed := 0
	belowTarget := 0
	for _, res := range results {
		if res.ExitCode == 0 && res.Error == "" {
			success++
			target := res.CoverageTarget
			if target <= 0 {
				target = reportCoverageTarget
			}
			if res.Coverage != "" && target > 0 && res.CoverageNum < target {
				belowTarget++
			}
		} else {
			failed++
		}
	}

	if summaryOnly {
		// Header
		sb.WriteString("=== Execution Report ===\n")
		sb.WriteString(fmt.Sprintf("%d tasks | %d passed | %d failed", len(results), success, failed))
		if belowTarget > 0 {
			sb.WriteString(fmt.Sprintf(" | %d below %.0f%%", belowTarget, reportCoverageTarget))
		}
		sb.WriteString("\n\n")

		// Task Results - each task gets: Did + Files + Tests + Coverage
		sb.WriteString("## Task Results\n")

		for _, res := range results {
			taskID := sanitizeOutput(res.TaskID)
			coverage := sanitizeOutput(res.Coverage)
			keyOutput := sanitizeOutput(res.KeyOutput)
			logPath := sanitizeOutput(res.LogPath)
			filesChanged := sanitizeOutput(strings.Join(res.FilesChanged, ", "))

			target := res.CoverageTarget
			if target <= 0 {
				target = reportCoverageTarget
			}

			isSuccess := res.ExitCode == 0 && res.Error == ""
			isBelowTarget := isSuccess && coverage != "" && target > 0 && res.CoverageNum < target

			if isSuccess && !isBelowTarget {
				// Passed task: one block with Did/Files/Tests
				sb.WriteString(fmt.Sprintf("\n### %s %s", taskID, successSymbol))
				if coverage != "" {
					sb.WriteString(fmt.Sprintf(" %s", coverage))
				}
				sb.WriteString("\n")

				if keyOutput != "" {
					sb.WriteString(fmt.Sprintf("Did: %s\n", keyOutput))
				}
				if len(res.FilesChanged) > 0 {
					sb.WriteString(fmt.Sprintf("Files: %s\n", filesChanged))
				}
				if res.TestsPassed > 0 {
					sb.WriteString(fmt.Sprintf("Tests: %d passed\n", res.TestsPassed))
				}
				if logPath != "" {
					sb.WriteString(fmt.Sprintf("Log: %s\n", logPath))
				}

			} else if isSuccess {
				// Below target: add Gap info
				sb.WriteString(fmt.Sprintf("\n### %s %s %s (below %.0f%%)\n", taskID, warningSymbol, coverage, target))

				if keyOutput != "" {
					sb.WriteString(fmt.Sprintf("Did: %s\n", keyOutput))
				}
				if len(res.FilesChanged) > 0 {
					sb.WriteString(fmt.Sprintf("Files: %s\n", filesChanged))
				}
				if res.TestsPassed > 0 {
					sb.WriteString(fmt.Sprintf("Tests: %d passed\n", res.TestsPassed))
				}
				// Extract what's missing from coverage
				gap := sanitizeOutput(extractCoverageGap(res.Message))
				if gap != "" {
					sb.WriteString(fmt.Sprintf("Gap: %s\n", gap))
				}
				if logPath != "" {
					sb.WriteString(fmt.Sprintf("Log: %s\n", logPath))
				}

			} else {
				// Failed task: show error detail
				sb.WriteString(fmt.Sprintf("\n### %s %s FAILED\n", taskID, failedSymbol))
				sb.WriteString(fmt.Sprintf("Exit code: %d\n", res.ExitCode))
				if errText := sanitizeOutput(res.Error); errText != "" {
					sb.WriteString(fmt.Sprintf("Error: %s\n", errText))
				}
				// Show context from output (last meaningful lines)
				detail := sanitizeOutput(extractErrorDetail(res.Message, 300))
				if detail != "" {
					sb.WriteString(fmt.Sprintf("Detail: %s\n", detail))
				}
				if logPath != "" {
					sb.WriteString(fmt.Sprintf("Log: %s\n", logPath))
				}
			}
		}

		// Summary section
		sb.WriteString("\n## Summary\n")
		sb.WriteString(fmt.Sprintf("- %d/%d completed successfully\n", success, len(results)))

		if belowTarget > 0 || failed > 0 {
			var needFix []string
			var needCoverage []string
			for _, res := range results {
				if res.ExitCode != 0 || res.Error != "" {
					taskID := sanitizeOutput(res.TaskID)
					reason := sanitizeOutput(res.Error)
					if reason == "" && res.ExitCode != 0 {
						reason = fmt.Sprintf("exit code %d", res.ExitCode)
					}
					reason = safeTruncate(reason, 50)
					needFix = append(needFix, fmt.Sprintf("%s (%s)", taskID, reason))
					continue
				}

				target := res.CoverageTarget
				if target <= 0 {
					target = reportCoverageTarget
				}
				if res.Coverage != "" && target > 0 && res.CoverageNum < target {
					needCoverage = append(needCoverage, sanitizeOutput(res.TaskID))
				}
			}
			if len(needFix) > 0 {
				sb.WriteString(fmt.Sprintf("- Fix: %s\n", strings.Join(needFix, ", ")))
			}
			if len(needCoverage) > 0 {
				sb.WriteString(fmt.Sprintf("- Coverage: %s\n", strings.Join(needCoverage, ", ")))
			}
		}

	} else {
		// Legacy full output mode
		sb.WriteString("=== Parallel Execution Summary ===\n")
		sb.WriteString(fmt.Sprintf("Total: %d | Success: %d | Failed: %d\n\n", len(results), success, failed))

		for _, res := range results {
			taskID := sanitizeOutput(res.TaskID)
			sb.WriteString(fmt.Sprintf("--- Task: %s ---\n", taskID))
			if res.Error != "" {
				sb.WriteString(
					fmt.Sprintf(
						"Status: FAILED (exit code %d)\nError: %s\n", res.ExitCode, sanitizeOutput(res.Error),
					),
				)
			} else if res.ExitCode != 0 {
				sb.WriteString(fmt.Sprintf("Status: FAILED (exit code %d)\n", res.ExitCode))
			} else {
				sb.WriteString("Status: SUCCESS\n")
			}
			if res.Coverage != "" {
				sb.WriteString(fmt.Sprintf("Coverage: %s\n", sanitizeOutput(res.Coverage)))
			}
			if res.SessionID != "" {
				sb.WriteString(fmt.Sprintf("Session: %s\n", sanitizeOutput(res.SessionID)))
			}
			if res.LogPath != "" {
				logPath := sanitizeOutput(res.LogPath)
				if res.sharedLog {
					sb.WriteString(fmt.Sprintf("Log: %s (shared)\n", logPath))
				} else {
					sb.WriteString(fmt.Sprintf("Log: %s\n", logPath))
				}
			}
			if res.Message != "" {
				message := sanitizeOutput(res.Message)
				if message != "" {
					sb.WriteString(fmt.Sprintf("\n%s\n", message))
				}
			}
			sb.WriteString("\n")
		}
	}

	return sb.String()
}

func buildCodexArgs(cfg *config, targetArg string) []string {
	if cfg == nil {
		panic("buildCodexArgs: nil config")
	}

	var resumeSessionID string
	isResume := cfg.Mode == "resume"
	if isResume {
		resumeSessionID = strings.TrimSpace(cfg.SessionID)
		if resumeSessionID == "" {
			logError("invalid config: resume mode requires non-empty session_id")
			isResume = false
		}
	}

	args := []string{"e"}

	// Default: auto-approve all operations.
	// Users can disable this by setting CODEX_REQUIRE_APPROVAL=true
	if !envFlagEnabled("CODEX_REQUIRE_APPROVAL") {
		args = append(args, "--dangerously-bypass-approvals-and-sandbox")
	}

	// Skip git repo check by default, but allow users to disable it if it causes API auth issues
	if !envFlagEnabled("CODEX_DISABLE_SKIP_GIT_CHECK") {
		args = append(args, "--skip-git-repo-check")
	}

	// Codex connects every server in ~/.codex/config.toml during startup.
	// Sub-agents skip that cost unless a workflow explicitly needs MCP tools.
	if !cfg.WithMCP {
		args = append(args, "-c", "mcp_servers={}")
	}

	if isResume {
		return append(
			args,
			"--json",
			"resume",
			resumeSessionID,
			targetArg,
		)
	}

	return append(
		args,
		"-C", cfg.WorkDir,
		"--json",
		targetArg,
	)
}

func runCodexTask(taskSpec taskSpec, silent bool, timeoutSec int) taskResult {
	return runCodexTaskWithContext(context.Background(), taskSpec, nil, nil, false, silent, timeoutSec)
}

func runCodexProcess(
	parentCtx context.Context,
	codexArgs []string,
	taskText string,
	useStdin bool,
	timeoutSec int,
) (message, threadID string, exitCode int) {
	res := runCodexTaskWithContext(
		parentCtx, taskSpec{Task: taskText, WorkDir: defaultWorkdir, Mode: "new", UseStdin: useStdin}, nil, codexArgs,
		true, false, timeoutSec,
	)
	return res.Message, res.SessionID, res.ExitCode
}

func runCodexTaskWithContext(
	parentCtx context.Context,
	taskSpec taskSpec,
	backend backend,
	customArgs []string,
	useCustomArgs bool,
	silent bool,
	timeoutSec int,
) taskResult {
	if parentCtx == nil {
		parentCtx = taskSpec.Context
	}
	if parentCtx == nil {
		parentCtx = context.Background()
	}

	result := taskResult{TaskID: taskSpec.ID}
	injectedLogger := taskLoggerFromContext(parentCtx)
	logger := injectedLogger

	cfg := &config{
		Mode:                 taskSpec.Mode,
		Task:                 taskSpec.Task,
		SessionID:            taskSpec.SessionID,
		WorkDir:              taskSpec.WorkDir,
		Backend:              defaultBackendName,
		ClaudeModel:          taskSpec.ClaudeModel,
		ClaudeEffort:         taskSpec.ClaudeEffort,
		NoSessionPersistence: taskSpec.NoSessionPersistence,
		GrokModel:            taskSpec.GrokModel,
		KimiModel:            taskSpec.KimiModel,
		OpencodeModel:        taskSpec.OpencodeModel,
		Progress:             taskSpec.Progress,
		WithMCP:              taskSpec.WithMCP,
	}

	commandName := codexCommand
	argsBuilder := buildCodexArgsFn
	if backend != nil {
		commandName = backend.Command()
		argsBuilder = backend.BuildArgs
		cfg.Backend = backend.Name()
	} else if taskSpec.Backend != "" {
		cfg.Backend = taskSpec.Backend
	} else if commandName != "" {
		cfg.Backend = commandName
	}

	if cfg.Mode == "" {
		cfg.Mode = "new"
	}
	if cfg.WorkDir == "" {
		cfg.WorkDir = defaultWorkdir
	}

	if cfg.Mode == "resume" && strings.TrimSpace(cfg.SessionID) == "" {
		result.ExitCode = 1
		result.Error = "resume mode requires non-empty session_id"
		return result
	}

	useStdin := taskSpec.UseStdin
	targetArg := taskSpec.Task

	// Antigravity CLI does not support "-" as stdin marker for -p flag.
	promptBackend := cfg.Backend == "antigravity" || cfg.Backend == "agy" || cfg.Backend == "grok" ||
		cfg.Backend == "kimi" ||
		cfg.Backend == "opencode"
	promptDirect := useStdin && promptBackend
	if useStdin && !promptDirect {
		targetArg = "-"
	}

	var codexArgs []string
	if useCustomArgs {
		codexArgs = customArgs
	} else {
		codexArgs = argsBuilder(cfg, targetArg)
	}

	// Start WebServer for this task (single-panel, random port, short-lived)
	// Skip in lite mode for better performance
	var webSessionID string
	if !liteMode && globalWebServer == nil {
		globalWebServer = newWebServer(cfg.Backend)
		if err := globalWebServer.start(); err != nil {
			logWarn(fmt.Sprintf("Failed to start web server: %v", err))
		}
	}

	// Generate a unique session ID for WebServer tracking
	if !liteMode && globalWebServer != nil {
		webSessionID = fmt.Sprintf("%s-%d-%s", cfg.Backend, time.Now().UnixMilli(), rand.Text())
		globalWebServer.startSession(webSessionID, cfg.Backend, taskSpec.Task)
	}

	prefixMsg := func(msg string) string {
		if taskSpec.ID == "" {
			return msg
		}
		return fmt.Sprintf("[Task: %s] %s", taskSpec.ID, msg)
	}

	var logInfoFn func(string)
	var logWarnFn func(string)
	var logErrorFn func(string)

	if silent {
		// Silent mode: only persist to file when available; avoid stderr noise.
		logInfoFn = func(msg string) {
			if logger != nil {
				logger.info(prefixMsg(msg))
			}
		}
		logWarnFn = func(msg string) {
			if logger != nil {
				logger.warn(prefixMsg(msg))
			}
		}
		logErrorFn = func(msg string) {
			if logger != nil {
				logger.error(prefixMsg(msg))
			}
		}
	} else {
		logInfoFn = func(msg string) { logInfo(prefixMsg(msg)) }
		logWarnFn = func(msg string) { logWarn(prefixMsg(msg)) }
		logErrorFn = func(msg string) { logError(prefixMsg(msg)) }
	}

	stderrBuf := &tailBuffer{limit: stderrCaptureLimit}

	var stdoutLogger *logWriter
	var stderrLogger *logWriter

	var tempLogger *fileLogger
	if logger == nil && silent && activeLogger() == nil {
		if l, err := newLogger(); err == nil {
			setLogger(l)
			tempLogger = l
			logger = l
		}
	}
	defer func() {
		if tempLogger != nil {
			_ = closeLogger()
		}
	}()
	defer func() {
		if result.LogPath != "" || logger == nil {
			return
		}
		result.LogPath = logger.logPath()
	}()
	if logger == nil {
		logger = activeLogger()
	}
	if logger != nil {
		result.LogPath = logger.logPath()
	}

	if !silent {
		// Note: Empty prefix ensures backend output is logged as-is without any wrapper format.
		// This preserves the original stdout/stderr content from backend CLIs.
		// Trade-off: Reduces distinguishability between stdout/stderr in logs, but maintains
		// output fidelity which is critical for debugging backend-specific issues.
		stdoutLogger = newLogWriter("", codexLogLineLimit)
		stderrLogger = newLogWriter("", codexLogLineLimit)
	}

	ctx := parentCtx
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	attachStderr := func(msg string) string {
		stderr := strings.TrimSpace(stderrBuf.String())
		if stderr == "" {
			return msg
		}
		return fmt.Sprintf("%s; stderr: %s", msg, stderr)
	}

	isAntigravityBackend := cfg.Backend == "antigravity" || cfg.Backend == "agy"
	var antigravityLogPath string
	if isAntigravityBackend {
		if f, err := os.CreateTemp("", "codeagent-antigravity-*.log"); err == nil {
			antigravityLogPath = f.Name()
			_ = f.Close()
			defer func() {
				if err := os.Remove(antigravityLogPath); err != nil && !errors.Is(err, os.ErrNotExist) {
					logWarn("I/O operation failed: " + err.Error())
				}
			}()
			codexArgs = withAntigravityLogFile(codexArgs, antigravityLogPath)
		} else {
			logWarnFn("Failed to create Antigravity log file: " + err.Error())
		}
	}

	cmd := newCommandRunner(ctx, commandName, codexArgs...)

	// 统一处理所有后端的环境变量
	// 修复 Windows Git Bash 后台进程 PATH 继承问题
	env := loadMinimalEnvSettings()
	if env == nil {
		env = make(map[string]string)
	}
	maps.Copy(env, loadModelProxyEnv(cfg.Backend))
	cmd.SetEnv(env) // SetEnv 会自动合并 os.Environ() (executor.go:122-161)

	// Set working directory for backends that don't support -C flag.
	// - Codex: passes workdir via -C flag, skip cmd.Dir to avoid conflicts.
	// - Claude and Antigravity: use cmd.Dir as project context.
	if cfg.Mode != "resume" && cfg.WorkDir != "" {
		switch commandName {
		case "codex":
			// Codex uses -C flag, don't set cmd.Dir
		default:
			cmd.SetDir(cfg.WorkDir)
		}
	}

	var antigravityStderrFile *os.File
	var antigravityStderrPath string
	if isAntigravityBackend {
		if f, err := os.CreateTemp("", "codeagent-antigravity-stderr-*.log"); err == nil {
			antigravityStderrFile = f
			antigravityStderrPath = f.Name()
			defer func() {
				if err := os.Remove(antigravityStderrPath); err != nil && !errors.Is(err, os.ErrNotExist) {
					logWarn("I/O operation failed: " + err.Error())
				}
			}()
			defer func() {
				if err := f.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
					logWarn("I/O operation failed: " + err.Error())
				}
			}()
			cmd.SetStderr(f)
		} else {
			cmd.SetStderr(os.Stderr)
		}
	} else {
		stderrWriters := []io.Writer{stderrBuf}
		if stderrLogger != nil {
			stderrWriters = append(stderrWriters, stderrLogger)
		}

		// Filter noisy stderr output for all backends
		var stderrFilter *filteringWriter
		if !silent {
			stderrFilter = newFilteringWriter(os.Stderr, noisePatterns)
			defer func() {
				if err := stderrFilter.Flush(); err != nil {
					logWarnFn("Flush stderr output failed: " + err.Error())
				}
			}()
			stderrWriters = append([]io.Writer{stderrFilter}, stderrWriters...)
		}
		if len(stderrWriters) == 1 {
			cmd.SetStderr(stderrWriters[0])
		} else {
			cmd.SetStderr(io.MultiWriter(stderrWriters...))
		}
	}

	var stdinPipe io.WriteCloser
	var err error
	if useStdin && !promptDirect {
		stdinPipe, err = cmd.StdinPipe()
		if err != nil {
			logErrorFn("Failed to create stdin pipe: " + err.Error())
			result.ExitCode = 1
			result.Error = attachStderr("failed to create stdin pipe: " + err.Error())
			return result
		}
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		logErrorFn("Failed to create stdout pipe: " + err.Error())
		result.ExitCode = 1
		result.Error = attachStderr("failed to create stdout pipe: " + err.Error())
		return result
	}

	stdoutReader := io.Reader(stdout)
	if stdoutLogger != nil {
		stdoutReader = io.TeeReader(stdout, stdoutLogger)
	}

	// 启动子进程前开始读取，避免启动阶段的输出填满管道
	completeSeen := make(chan struct{}, 1)
	parseCh := make(chan parseResult, 1)

	// Create onContent callback for streaming to WebServer
	var onContentCallback func(content, contentType string)
	if globalWebServer != nil && webSessionID != "" {
		sessionID := webSessionID
		backendName := cfg.Backend
		onContentCallback = func(content, contentType string) {
			globalWebServer.sendContentWithType(sessionID, backendName, content, contentType)
		}
	}

	var onProgressCallback func(line string)
	if cfg.Progress {
		onProgressCallback = func(line string) {
			if _, err := fmt.Fprintln(os.Stderr, line); err != nil {
				logWarn("I/O operation failed: " + err.Error())
			}
		}
	}

	// Emit Session-ID to stderr as soon as the backend reports it.
	// This lets Claude Code capture the real session ID even if the
	// task later times out or fails (where the final SESSION_ID: line
	// in stdout would never be printed).
	// Skip in silent mode (parallel tasks) to avoid polluting stderr.
	var sessionIDEmitted bool
	var onSessionStartedCallback func(string)
	if !silent && !cfg.NoSessionPersistence {
		onSessionStartedCallback = func(id string) {
			if sessionIDEmitted || id == "" {
				return
			}
			sessionIDEmitted = true
			if _, err := fmt.Fprintf(os.Stderr, "  Session-ID: %s\n", id); err != nil {
				logWarn("I/O operation failed: " + err.Error())
			}
		}
	}

	go func() {
		if isAntigravityBackend {
			msg, tid, failure := parseAntigravityStream(
				stdoutReader, agyStreamHandlers{
					onSession: onSessionStartedCallback,
					onText: func(text string) {
						if onContentCallback != nil {
							onContentCallback(text, "text")
						}
					},
					onLine: onProgressCallback,
				},
			)
			select {
			case completeSeen <- struct{}{}:
			default:
			}
			if globalWebServer != nil && webSessionID != "" {
				globalWebServer.endSession(webSessionID, cfg.Backend)
			}
			parseCh <- parseResult{message: msg, threadID: tid, failure: failure}
			return
		}

		msg, tid := parseJSONStreamInternalWithContent(
			stdoutReader, logWarnFn, logInfoFn, nil, func() {
				select {
				case completeSeen <- struct{}{}:
				default:
				}
				// Notify WebServer that session is complete
				if globalWebServer != nil && webSessionID != "" {
					globalWebServer.endSession(webSessionID, cfg.Backend)
				}
			}, onContentCallback, onProgressCallback, onSessionStartedCallback,
		)
		select {
		case completeSeen <- struct{}{}:
		default:
		}
		parseCh <- parseResult{message: msg, threadID: tid}
	}()

	logInfoFn(
		fmt.Sprintf(
			"Starting %s with args: %s %s...", commandName, commandName,
			strings.Join(codexArgs[:min(5, len(codexArgs))], " "),
		),
	)

	if err := cmd.Start(); err != nil {
		closeWithReason(stdout, stdoutCloseReasonWait)
		<-parseCh
		if strings.Contains(err.Error(), "executable file not found") {
			msg := fmt.Sprintf("%s command not found in PATH", commandName)
			logErrorFn(msg)
			result.ExitCode = 127
			result.Error = attachStderr(msg)
			return result
		}
		logErrorFn("Failed to start " + commandName + ": " + err.Error())
		result.ExitCode = 1
		result.Error = attachStderr("failed to start " + commandName + ": " + err.Error())
		return result
	}

	logInfoFn(fmt.Sprintf("Starting %s with PID: %d", commandName, cmd.Process().Pid()))
	if logger != nil {
		logInfoFn(fmt.Sprintf("Log capturing to: %s", logger.logPath()))
	}

	var stdinDone chan error
	if useStdin && stdinPipe != nil {
		stdinDone = make(chan error, 1)
		logInfoFn(fmt.Sprintf("Writing %d chars to stdin...", len(taskSpec.Task)))
		go func(data string) {
			written, writeErr := io.WriteString(stdinPipe, data)
			if writeErr == nil && written != len(data) {
				writeErr = io.ErrShortWrite
			}
			if err := stdinPipe.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
				writeErr = errors.Join(writeErr, err)
			}
			logInfoFn("Stdin closed")
			stdinDone <- writeErr
		}(taskSpec.Task)
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	var (
		waitErr             error
		forceKillTimer      *forceKillTimer
		ctxCancelled        bool
		messageTimer        *time.Timer
		messageTimerCh      <-chan time.Time
		forcedAfterComplete bool
		terminated          bool
		// Fallback exit timer: ensures loop exits even if waitCh never returns
		// This handles Windows edge case where child processes hold stdout handles
		fallbackExitTimer   *time.Timer
		fallbackExitTimerCh <-chan time.Time
	)

waitLoop:
	for {
		select {
		case waitErr = <-waitCh:
			break waitLoop
		case <-ctx.Done():
			ctxCancelled = true
			logErrorFn(cancelReason(commandName, ctx))
			if !terminated {
				if timer := terminateCommandFn(cmd); timer != nil {
					forceKillTimer = timer
					terminated = true
				}
			}
			waitErr = <-waitCh
			break waitLoop
		case <-messageTimerCh:
			forcedAfterComplete = true
			messageTimerCh = nil
			if !terminated {
				logWarnFn(fmt.Sprintf("%s output parsed; terminating lingering backend", commandName))
				// 终止进程前关闭读取端，释放等待后代关闭 stdout 的解析器
				closeWithReason(stdout, "messageTimer")
				if timer := terminateCommandFn(cmd); timer != nil {
					forceKillTimer = timer
					terminated = true
				}
			}
			// Wait 在信号处理或其他输出清理中持续阻塞时，按既定时限结束等待
			if fallbackExitTimer == nil {
				fallbackDelay := time.Duration(forceKillDelay.Load()+2) * time.Second
				fallbackExitTimer = time.NewTimer(fallbackDelay)
				fallbackExitTimerCh = fallbackExitTimer.C
				logWarnFn(fmt.Sprintf("Fallback exit timer started: %v", fallbackDelay))
			}
		case <-fallbackExitTimerCh:
			// Fallback exit: waitCh didn't return in time, force exit
			logWarnFn("Fallback exit timer fired: forcing loop exit (waitCh blocked)")
			forcedAfterComplete = true
			break waitLoop
		case <-completeSeen:
			if messageTimer != nil {
				continue
			}
			messageTimer = time.NewTimer(resolvePostMessageDelay())
			messageTimerCh = messageTimer.C
		}
	}

	// Clean up fallback exit timer
	if fallbackExitTimer != nil {
		if !fallbackExitTimer.Stop() {
			select {
			case <-fallbackExitTimer.C:
			default:
			}
		}
	}

	if messageTimer != nil {
		if !messageTimer.Stop() {
			select {
			case <-messageTimer.C:
			default:
			}
		}
	}

	if forceKillTimer != nil {
		forceKillTimer.stop()
	}

	if antigravityStderrFile != nil {
		_ = antigravityStderrFile.Sync()
		if data, err := os.ReadFile(antigravityStderrPath); err == nil && len(data) > 0 {
			_, _ = stderrBuf.Write(data)
			if stderrLogger != nil {
				_, _ = stderrLogger.Write(data)
			}
		}
	}

	var parsed parseResult
	switch {
	case ctxCancelled:
		closeWithReason(stdout, stdoutCloseReasonCtx)
		parsed = <-parseCh
	default:
		if pipe, ok := stdout.(*stdoutPipe); ok {
			if err := pipe.drain(); err != nil && !errors.Is(err, os.ErrClosed) {
				logWarnFn("Set stdout drain deadline failed: " + err.Error())
				closeWithReason(stdout, stdoutCloseReasonDrain)
			}
			stopDrainOnCancel := context.AfterFunc(
				ctx, func() {
					closeWithReason(stdout, stdoutCloseReasonCtx)
				},
			)
			parsed = <-parseCh
			stopDrainOnCancel()
			closeWithReason(stdout, stdoutCloseReasonWait)
		} else {
			drainTimer := time.NewTimer(stdoutDrainTimeout)
			defer drainTimer.Stop()

			select {
			case parsed = <-parseCh:
				closeWithReason(stdout, stdoutCloseReasonWait)
			case <-ctx.Done():
				closeWithReason(stdout, stdoutCloseReasonCtx)
				parsed = <-parseCh
			case <-drainTimer.C:
				closeWithReason(stdout, stdoutCloseReasonDrain)
				parsed = <-parseCh
			}
		}
	}

	var stdinErr error
	if stdinDone != nil {
		if err := stdinPipe.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
			stdinErr = err
		}
		stdinErr = errors.Join(stdinErr, <-stdinDone)
	}
	if isAntigravityBackend {
		result.SessionID = parsed.threadID
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		if errors.Is(ctxErr, context.DeadlineExceeded) {
			if isAntigravityBackend && isAntigravityAuthenticationPrompt(stderrBuf.String()) {
				msg := antigravityAuthenticationFailureMessage()
				logErrorFn(msg)
				result.ExitCode = 1
				result.Error = attachStderr(msg)
				return result
			}
			result.ExitCode = 124
			result.Error = attachStderr(fmt.Sprintf("%s execution timeout", commandName))
			return result
		}
		result.ExitCode = 130
		result.Error = attachStderr("execution cancelled")
		return result
	}

	message := parsed.message
	threadID := parsed.threadID
	if isAntigravityBackend &&
		(isAntigravityAuthenticationFailure(message, stderrBuf.String()) ||
			isAntigravityAuthenticationFailure(parsed.failure, "")) {
		msg := antigravityAuthenticationFailureMessage()
		logErrorFn(msg)
		result.ExitCode = 1
		result.Error = attachStderr(msg)
		return result
	}

	if waitErr != nil {
		if forcedAfterComplete && parsed.message != "" {
			logWarnFn(fmt.Sprintf("%s terminated after delivering output", commandName))
		} else {
			if isAntigravityBackend {
				if msg := antigravityLogDiagnosticMessage(antigravityLogPath, true); msg != "" {
					logErrorFn(msg)
					result.ExitCode = 1
					result.Error = attachStderr(msg)
					return result
				}
			}
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				code := exitErr.ExitCode()
				logErrorFn(fmt.Sprintf("%s exited with status %d", commandName, code))
				result.ExitCode = code
				result.Error = attachStderr(fmt.Sprintf("%s exited with status %d", commandName, code))
				return result
			}
			logErrorFn(commandName + " error: " + waitErr.Error())
			result.ExitCode = 1
			result.Error = attachStderr(commandName + " error: " + waitErr.Error())
			return result
		}
	}
	if parsed.failure != "" {
		result.ExitCode = 1
		result.Message = message
		result.Error = attachStderr("Antigravity stream failed: " + parsed.failure)
		logErrorFn(result.Error)
		return result
	}
	if stdinErr != nil {
		result.ExitCode = 1
		result.Message = message
		result.Error = attachStderr("failed to write task input: " + stdinErr.Error())
		logErrorFn(result.Error)
		return result
	}
	if message == "" {
		if isAntigravityBackend {
			if msg := antigravityLogDiagnosticMessage(antigravityLogPath, false); msg != "" {
				logErrorFn(msg)
				result.ExitCode = 1
				result.Error = attachStderr(msg)
				return result
			}
			logWarnFn("Antigravity returned empty output; retrying with pseudo-TTY")
			ptyResult, ptyErr := runAntigravityPTYRetryFn(ctx, commandName, codexArgs, cfg.WorkDir, env)
			if ptyResult.threadID != "" {
				result.SessionID = ptyResult.threadID
			}
			if ctxErr := ctx.Err(); ctxErr != nil {
				result.ExitCode = 130
				result.Error = attachStderr("execution cancelled")
				if errors.Is(ctxErr, context.DeadlineExceeded) {
					result.ExitCode = 124
					result.Error = attachStderr(commandName + " execution timeout")
				}
				return result
			}
			if ptyResult.message != "" && ptyErr == nil {
				result.ExitCode = 0
				result.Message = ptyResult.message
				if result.LogPath == "" && injectedLogger != nil {
					result.LogPath = injectedLogger.logPath()
				}
				return result
			}
			if ptyErr != nil {
				logWarnFn("Antigravity pseudo-TTY retry failed: " + ptyErr.Error())
			}
			if ptyResult.message != "" {
				msg := "Antigravity pseudo-TTY retry failed: " + ptyResult.message
				logErrorFn(msg)
				result.ExitCode = 1
				result.Error = attachStderr(msg)
				return result
			}
			if msg := antigravityLogDiagnosticMessage(antigravityLogPath, true); msg != "" {
				logErrorFn(msg)
				result.ExitCode = 1
				result.Error = attachStderr(msg)
				return result
			}
			msg := antigravityEmptyOutputMessage()
			logErrorFn(msg)
			result.ExitCode = 1
			result.Error = attachStderr(msg)
			return result
		}
		logErrorFn(fmt.Sprintf("%s completed without agent_message output", commandName))
		result.ExitCode = 1
		result.Error = attachStderr(fmt.Sprintf("%s completed without agent_message output", commandName))
		return result
	}

	if stdoutLogger != nil {
		stdoutLogger.Flush()
	}
	if stderrLogger != nil {
		stderrLogger.Flush()
	}

	result.ExitCode = 0
	result.Message = message
	result.SessionID = threadID
	if result.LogPath == "" && injectedLogger != nil {
		result.LogPath = injectedLogger.logPath()
	}

	return result
}

func antigravityAuthenticationFailureMessage() string {
	return "Antigravity authentication failed; check agy login, real HOME, " +
		"Linux/WSL keyring or DBus, and proxy settings"
}

func antigravityEmptyOutputMessage() string {
	return strings.Join(
		[]string{
			"Antigravity completed without output; agy can drop stdout in non-interactive runs,",
			"so retry in an interactive terminal or update agy",
		},
		" ",
	)
}

func withAntigravityLogFile(args []string, path string) []string {
	if path == "" {
		return args
	}
	extra := []string{"--log-file", path}
	for i, arg := range args {
		if arg == "-p" || arg == "--print" || arg == "--prompt" || arg == "-i" || arg == "--prompt-interactive" {
			out := make([]string, 0, len(args)+len(extra))
			out = append(out, args[:i]...)
			out = append(out, extra...)
			out = append(out, args[i:]...)
			return out
		}
	}
	out := append([]string(nil), args...)
	return append(out, extra...)
}

func antigravityLogDiagnosticMessage(path string, includeAuth bool) string {
	if path == "" {
		return ""
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return ""
	}
	return antigravityLogDiagnostic(string(data), includeAuth)
}

func antigravityLogDiagnostic(logText string, includeAuth bool) string {
	lower := strings.ToLower(logText)
	authenticated := strings.Contains(lower, "silent auth succeeded") ||
		strings.Contains(lower, "authenticated successfully")
	switch {
	case strings.Contains(lower, "user location is not supported for the api use"):
		return "Antigravity backend rejected the request: User location is not supported for the API use"
	case includeAuth && strings.Contains(lower, "you are not logged into antigravity") && !authenticated:
		return antigravityAuthenticationFailureMessage()
	case strings.Contains(lower, "resource_exhausted") || strings.Contains(lower, "quota exhausted") ||
		strings.Contains(lower, "quota exceeded") || strings.Contains(lower, "insufficient quota"):
		return "Antigravity backend rejected the request: quota exhausted"
	case strings.Contains(lower, "permission_denied"):
		return "Antigravity backend rejected the request: permission denied"
	case strings.Contains(lower, "failed_precondition"):
		return "Antigravity backend rejected the request: FAILED_PRECONDITION"
	}
	return ""
}

func runAntigravityPTYRetry(
	ctx context.Context,
	commandName string,
	args []string,
	workDir string,
	env map[string]string,
) (parseResult, error) {
	if runtime.GOOS == "windows" {
		return parseResult{}, errors.New("pty retry is not supported on windows")
	}
	if _, err := exec.LookPath("script"); err != nil {
		return parseResult{}, err
	}

	var commandLine strings.Builder
	commandLine.WriteString(shellQuote(commandName))
	for _, arg := range args {
		commandLine.WriteString(" " + shellQuote(arg))
	}

	scriptArgs := []string{"-qec", commandLine.String(), "/dev/null"}
	if runtime.GOOS == "darwin" {
		scriptArgs = []string{"-q", "/dev/null", "sh", "-lc", commandLine.String()}
	}

	cmd := commandContext(ctx, "script", scriptArgs...)
	isolateProcessGroup(cmd)
	if workDir != "" {
		cmd.Dir = workDir
	}
	cmd.Env = mergeEnv(env)
	output, err := cmd.CombinedOutput()
	message, id, failure := parseAntigravityStream(
		strings.NewReader(cleanPTYOutput(string(output))),
		agyStreamHandlers{},
	)
	parsed := parseResult{message: message, threadID: id, failure: failure}
	if ctxErr := ctx.Err(); ctxErr != nil {
		err = ctxErr
	} else if failure != "" {
		err = errors.Join(err, errors.New(failure))
	} else if message == "" && err == nil {
		err = errors.New("pty retry produced no output")
	}
	return parsed, err
}

func shellQuote(value string) string {
	if value == "" {
		return "''"
	}
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func mergeEnv(env map[string]string) []string {
	merged := make(map[string]string, len(env)+len(os.Environ()))
	for _, kv := range os.Environ() {
		key, value, ok := strings.Cut(kv, "=")
		if ok && key != "" {
			merged[key] = value
		}
	}
	for key, value := range env {
		if strings.TrimSpace(key) != "" {
			merged[key] = value
		}
	}

	keys := make([]string, 0, len(merged))
	for key := range merged {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	out := make([]string, 0, len(keys))
	for _, key := range keys {
		out = append(out, key+"="+merged[key])
	}
	return out
}

func cleanPTYOutput(output string) string {
	output = ansiEscapePattern.ReplaceAllString(output, "")
	output = strings.ReplaceAll(output, "\r\n", "\n")
	output = strings.ReplaceAll(output, "\r", "\n")
	return strings.TrimSpace(output)
}

func isAntigravityAuthenticationFailure(stdout, stderr string) bool {
	return isAntigravityAuthenticationFailureLine(stderr) ||
		isAntigravityAuthenticationFailureLine(stdout) ||
		isAntigravityAuthenticationPrompt(stderr)
}

func isAntigravityAuthenticationFailureLine(output string) bool {
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.ToLower(strings.TrimSpace(line))
		if strings.HasPrefix(line, "authentication required") ||
			strings.HasPrefix(line, "error: authentication required") ||
			strings.HasPrefix(line, "error: authentication timed out") ||
			strings.HasPrefix(line, "authentication timed out") ||
			strings.HasPrefix(line, "login required") ||
			strings.HasPrefix(line, "error: login required") {
			return true
		}
	}
	return false
}

func isAntigravityAuthenticationPrompt(output string) bool {
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.ToLower(strings.TrimSpace(line))
		if strings.HasPrefix(line, "waiting for authentication") ||
			strings.Contains(line, "please visit the url to log in") {
			return true
		}
	}
	return false
}

func forwardSignals(ctx context.Context, cmd commandRunner, logErrorFn func(string)) {
	notify := signalNotifyFn
	stop := signalStopFn
	if notify == nil {
		notify = signal.Notify
	}
	if stop == nil {
		stop = signal.Stop
	}

	sigCh := make(chan os.Signal, 1)
	notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		defer stop(sigCh)
		select {
		case sig := <-sigCh:
			logErrorFn(fmt.Sprintf("Received signal: %v", sig))
			if proc := cmd.Process(); proc != nil {
				// Windows does not support SIGTERM - use taskkill /T to kill process tree
				if isWindows() {
					if err := killProcessTree(proc.Pid()); err != nil {
						_ = proc.Kill()
					}
				} else {
					if err := killProcessGroup(proc.Pid(), syscall.SIGTERM); err != nil {
						_ = proc.Signal(syscall.SIGTERM)
					}
					time.AfterFunc(
						time.Duration(forceKillDelay.Load())*time.Second, func() {
							if p := cmd.Process(); p != nil {
								if err := killProcessGroup(p.Pid(), syscall.SIGKILL); err != nil {
									_ = p.Kill()
								}
							}
						},
					)
				}
			}
		case <-ctx.Done():
		}
	}()
}

func cancelReason(commandName string, ctx context.Context) string {
	if ctx == nil {
		return "Context cancelled"
	}

	if commandName == "" {
		commandName = codexCommand
	}

	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Sprintf("%s execution timeout", commandName)
	}

	return fmt.Sprintf("Execution cancelled, terminating %s process", commandName)
}

type stdoutReasonCloser interface {
	CloseWithReason(string) error
}

func closeWithReason(rc io.ReadCloser, reason string) {
	if rc == nil {
		return
	}
	if c, ok := rc.(stdoutReasonCloser); ok {
		_ = c.CloseWithReason(reason)
		return
	}
	_ = rc.Close()
}

type forceKillTimer struct {
	timer   *time.Timer
	done    chan struct{}
	stopped atomic.Bool
	drained atomic.Bool
}

func (t *forceKillTimer) stop() {
	if t == nil || t.timer == nil {
		return
	}
	if !t.timer.Stop() {
		<-t.done
		t.drained.Store(true)
	}
	t.stopped.Store(true)
}

// killProcessTree terminates a process and all its child processes on Windows.
// Uses taskkill /T /F /PID which recursively kills the entire process tree.
// This is necessary because Codex CLI may spawn child processes (Node.js workers, etc.)
// that inherit stdout handles and prevent the parent from exiting cleanly.
// Returns nil on non-Windows platforms or if the process has already exited.
func killProcessTree(pid int) error {
	if !isWindows() {
		return nil
	}
	if pid <= 0 {
		return nil
	}

	// taskkill /T = kill process tree, /F = force, /PID = process ID
	cmd := exec.Command("taskkill", "/T", "/F", "/PID", fmt.Sprintf("%d", pid))
	cmd.Stdout = nil
	cmd.Stderr = nil
	// Hide CMD window on Windows
	hideWindowsConsole(cmd)
	return cmd.Run()
}

func terminateCommand(cmd commandRunner) *forceKillTimer {
	if cmd == nil {
		return nil
	}
	proc := cmd.Process()
	if proc == nil {
		return nil
	}

	// Windows does not support SIGTERM - it silently fails without terminating the process.
	// This causes codeagent-wrapper to hang waiting for the process to exit.
	// On Windows, we use taskkill /T to kill the entire process tree, not just the main process.
	// This is critical because Codex CLI spawns child processes that hold stdout handles open.
	if isWindows() {
		pid := proc.Pid()
		if err := killProcessTree(pid); err != nil {
			// Fallback to direct Kill() if taskkill fails
			_ = proc.Kill()
		}
	} else {
		if err := killProcessGroup(proc.Pid(), syscall.SIGTERM); err != nil {
			_ = proc.Signal(syscall.SIGTERM)
		}
	}

	done := make(chan struct{}, 1)
	timer := time.AfterFunc(
		time.Duration(forceKillDelay.Load())*time.Second, func() {
			if p := cmd.Process(); p != nil {
				if isWindows() {
					_ = killProcessTree(p.Pid())
				} else if err := killProcessGroup(p.Pid(), syscall.SIGKILL); err != nil {
					_ = p.Kill()
				}
			}
			close(done)
		},
	)

	return &forceKillTimer{timer: timer, done: done}
}

func terminateProcess(cmd commandRunner) *time.Timer {
	if cmd == nil {
		return nil
	}
	proc := cmd.Process()
	if proc == nil {
		return nil
	}

	// Windows does not support SIGTERM - use taskkill /T to kill process tree
	if isWindows() {
		pid := proc.Pid()
		if err := killProcessTree(pid); err != nil {
			_ = proc.Kill()
		}
	} else {
		if err := killProcessGroup(proc.Pid(), syscall.SIGTERM); err != nil {
			_ = proc.Signal(syscall.SIGTERM)
		}
	}

	return time.AfterFunc(
		time.Duration(forceKillDelay.Load())*time.Second, func() {
			if p := cmd.Process(); p != nil {
				if isWindows() {
					_ = killProcessTree(p.Pid())
				} else if err := killProcessGroup(p.Pid(), syscall.SIGKILL); err != nil {
					_ = p.Kill()
				}
			}
		},
	)
}
