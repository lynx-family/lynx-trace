---
name: {{SKILL_NAME}}
description: {{SKILL_DESCRIPTION}}
---

{{SKILL_INSTRUCTION}}

## Appendix

### Tool Usage

The tools in this Skill can be invoked via the following CLI commands without additional configuration (e.g., MCP):

#### Trace Query Commands

| Command | Description |
|---------|-------------|
| `id` | Execute trace query by slice ID |
| `search` | Fuzzy-search trace events whose slice name or args contain the given text |
| `time-window` | Execute time window query |
| `aggregate` | Execute aggregate query |
| `ancestors` | Query ancestors of a slice |
| `descendants` | Query descendants of a slice |
| `flow` | Query flow events of a slice |
| `metadata` | Query trace metadata |
| `lynxview` | Query LynxView instances |
| `pipeline` | Query pipeline IDs for an instance |
| `pipeline-overview` | Query pipeline overview events |
| `metrics` | Query Lynx rendering metrics |
| `threads` | Query all threads from trace |
| `long-tasks` | Query long tasks on a specific track |
| `memory-paths` | Resolve optional `--workspace` and `--output` before preparation; allocate work space for this run |
| `memory-step` | Time an external command, a delegated/interactive interval, or record a skipped step using the current analysis run |
| `memory-analysis` | Analyze Lynx memory data and generate an interactive HTML report |
| `lynx-source-version` | Resolve source selection and collect platform evidence from the supplied Trace |
| `lynx-build-check` | Check capture evidence against the actual SDK target before executing a runtime build |
| `lynx-core-map` | Optional flattened-map export for legacy consumers; use `frontend-prepare` to preserve map layers |
| `page-metadata` | Inventory recorded page metadata and exact Gecko tuples; does not contact Gecko |
| `frontend-prepare` | Validate frontend or public runtime JS/map artifacts |
| `frontend-confirm` | Optional legacy approval record; not required for analysis |
| `memory-report` | Import finalized residual findings and source locations |
| `memory-snapshot` | Extract a JS heap snapshot embedded in a trace |
| `sql` | Execute raw SQL query |

**Before using `sql`, please read the [sql-guide](./references/sql-guide.md) guide first.**

#### Usage Examples

##### Trace Query Examples

- **Show help:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs --help
  ```

- **Query by slice ID:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs id --id 381 --path "https://example.com/trace.pftrace"
  ```

- **Fuzzy-search trace events:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs search --text 'loadBackground' --path "https://example.com/trace.pftrace"
  ```

- **Query by time window:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs time-window --start 27110135.548086 --end 27110139 --path "https://example.com/trace.pftrace"
  ```

- **Query aggregate:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs aggregate --start 27110135.548086 --end 27110139 --name "TemplateName" --path "https://example.com/trace.pftrace"
  ```

- **Query ancestors/descendants:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs ancestors --id 4894 --path "https://example.com/trace.pftrace"
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs descendants --id 4894 --path "https://example.com/trace.pftrace"
  ```

- **Query flow events:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs flow --id 6808 --path "https://example.com/trace.pftrace"
  ```

- **Query trace metadata:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs metadata --path "https://example.com/trace.pftrace"
  ```

- **Query LynxView instances:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs lynxview --path "https://example.com/trace.pftrace"
  ```

- **Query pipeline IDs:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs pipeline --instance-id "instance_123" --path "https://example.com/trace.pftrace"
  ```

- **Query pipeline overview:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs pipeline-overview --pipeline-id "pipeline_456" --path "https://example.com/trace.pftrace"
  ```

- **Query metrics:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs metrics --path "https://example.com/trace.pftrace"
  ```

- **Query threads:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs threads --path "https://example.com/trace.pftrace"
  ```

- **Query long tasks:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs long-tasks --track 6 --duration 16 --path "https://example.com/trace.pftrace"
  ```

- **Execute raw SQL query:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs sql --query "SELECT * FROM slice LIMIT 10" --path "https://example.com/trace.pftrace"
  ```

- **Analyze Lynx memory and stage the preliminary report in the allocated work directory:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs --source-preparation "$WORK/source-preparation.json" memory-analysis --path "/path/to/trace.pftrace" --output "$WORK/preliminary"
  ```

- **Extract a JS heap snapshot:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs --source-preparation "$WORK/source-preparation.json" memory-snapshot --path "/path/to/trace.pftrace" --snapshot-id "demo(shared bts)#123456" --output "$WORK/demo.heapsnapshot"
  ```

- **Using local file path:**

  ```bash
  $ node <path_to_the_skill>/scripts/trace_query.bundle.cjs metadata --path "/path/to/local/trace.pftrace"
  ```
