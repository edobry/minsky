# Meaningful Output Principles

Principles for ensuring every piece of information displayed to users serves a clear purpose and provides actionable value.

## Core Principle

**Every output line must answer: "How does this help the user accomplish their goal?"**

If the answer is unclear or "it doesn't," remove the line.

## The Information Value Test

Before including any information in user-facing output, verify it passes this test:

```
[ ] Actionable: Helps user make a decision or take action
[ ] Diagnostic: Helps user debug or understand system state
[ ] Confirmatory: Verifies user's expectation or assumption
[ ] Informative: Provides context user lacks and needs
```

If it fails all four categories, it's noise.

## Examples of Meaningful vs Meaningless Output

### Meaningful Output
```
✅ Authentication: GitHub token configured
   Token prefix: gith...                    ← Diagnostic: verify correct token
   Rate limit: 4233/5000 remaining         ← Actionable: shows quota status
```

### Meaningless Output
```
✅ Authentication: GitHub token configured
   Token source: configuration system      ← Noise: restates obvious information
   System: operational                     ← Noise: provides no value
```

## Common Anti-Patterns to Avoid

### 1. Redundant Status Messages
**Problem**: Restating information already conveyed
```
❌ "✅ Success: Operation completed successfully"
✅ "✅ Database migration completed"
```

### 2. Implementation Detail Exposure
**Problem**: Showing internal system mechanics without user benefit
```
❌ "Token source: configuration system"
✅ "Token prefix: gith..." (helps verify correct token)
```

### 3. Noise Padding
**Problem**: Adding lines to make output "look complete"
```
❌ Adding "Processing..." when no wait time expected
❌ "System status: normal" when system status isn't relevant
```

### 4. Obvious State Announcements
**Problem**: Telling users what they can already see
```
❌ "Verbose mode enabled" (when user passed --verbose)
❌ "Configuration loaded" (when showing config values)
```

## Verbose Mode Guidelines

Verbose output should provide **additional diagnostic value**, not just **more noise**.

### Good Verbose Information
- Timing information for performance debugging
- Token prefixes for credential verification
- Detailed error context for troubleshooting
- Configuration paths for system understanding

### Bad Verbose Information
- Restating main output in different words
- Internal process steps with no user benefit
- System state that users can't act upon
- Implementation details without diagnostic value

## Application in CLI Commands

### Status Commands
Show **current state** and **next actions**, not **how system works internally**
```
✅ "GitHub Issues backend needs setup:"
✅ "   Configure backend in .minsky/config.yaml:"
❌ "Configuration loaded from environment and file sources"
```

### Error Messages
Focus on **user action** and **resolution path**, not **internal failure details**
```
✅ "GitHub token not found. Set GITHUB_TOKEN or add to config file"
❌ "Token resolution failed in configuration loader module"
```

## Documentation Reference

This principle was derived from removing "Token source: configuration system" from GitHub status output (commit ec76afd9d) when user questioned: "what exactly is the point of 'Token source: configuration system'"

The line provided zero actionable value - users already knew authentication was configured from the status line above it.

## When to Apply This Rule

Apply during:
- CLI output design and review
- Error message construction
- Status and progress reporting
- Verbose mode implementation
- User interface text creation

## Enforcement

Before committing any user-facing output:
1. Apply the Information Value Test to each line
2. Remove lines that fail all four value categories
3. Verify remaining output serves user goals
4. Test with actual users when possible

**Goal**: Every piece of information should make users more effective, not just more informed.

# CLI Output Design Principles

**Learned from config command redesign experience**

## Core Philosophy: State, Not Process
- **Show WHAT is active**, not HOW it was determined
- **Current state only**, not implementation details or decision logic
- **Facts, not explanations** - users want to see their configuration, not learn about the system

## Design Principles

### 1. State Over Process
- Show current configuration/status, not the decision tree that led to it
- Avoid verbose explanations of system behavior
- Remove auto-detection rules, decision logic, and "how we got here" explanations

### 2. User-Centric Language
- Use terminology users understand, not technical jargon
- Explain what settings mean in practical terms
- Example: "Task Storage: Using Markdown files" instead of "Backend: markdown"

### 3. Follow Established CLI Tool Patterns
Study and emulate successful CLI tools:
- `git config --list` → shows key=value pairs, no explanations
- `docker info` → current system state, not how Docker works
- `kubectl config view` → effective configuration, not resolution logic
- `npm config list` → current values, not where they came from

### 4. Concise and Scannable
- Prioritize brevity over completeness
- Use emojis or symbols for visual organization
- Group related information together
- Avoid walls of text

### 5. Facts Not Explanations
- Present current state as facts
- Avoid educational content in command output
- Move verbose explanations to documentation
- Remove "Configuration Sources" and similar meta-information

## Output Formatting Guidelines

### Good Examples
```
📋 CURRENT CONFIGURATION
📁 Task Storage: Minsky database (Postgres)
🔐 Authentication: GitHub (env)
💾 Session Storage: Postgres database
```

### Bad Examples
```
Configuration Sources:
The configuration system loads settings from multiple sources in order...
[15+ lines of system explanation]

Backend Auto-Detection Rules:
1. If process/tasks.md exists, use markdown backend
2. If .minsky/tasks.json exists, use json-file backend
[verbose decision tree explanation]
```

## Implementation Guidelines

### Custom Formatters
- Use `outputFormatter` functions in CLI adapters
- Build complete output strings with template literals
- Avoid multiple `console.log()` calls
- Sanitize sensitive information (tokens, passwords)

### Credential Handling
- Hide sensitive tokens: `******************** (hidden)`
- Show source of credentials: `GitHub (env)` or `GitHub (file)`
- Never expose actual credential values

### Error Messages
- Be specific about what went wrong
- Provide actionable next steps
- Use the same concise, user-friendly language

## Anti-Patterns to Avoid
❌ **Verbose explanations**: "Minsky will choose task backend based on..."
❌ **Implementation details**: Auto-detection rules, decision trees, precedence explanations
❌ **Documentation in output**: Configuration source explanations, how the system works
❌ **Technical jargon**: "Backend: markdown" instead of "Task Storage: Markdown files"

## Good Patterns to Follow
✅ **Concise state**: `📁 Task Storage: Markdown files (process/tasks.md)`
✅ **User-focused labels**: "Task Storage" not "Backend", "Authentication" not "Credentials"
✅ **Essential context only**: Show file paths/sources when relevant to user action
✅ **Consistent format**: Similar to other CLI tools users already know

## Design Process
1. **Start with user needs**: What do they need to know to take action?
2. **Study comparable tools**: How do git, docker, kubectl handle similar output?
3. **Remove explanations**: If it explains HOW something works, remove it
4. **Test holistically**: Does this feel like other professional CLI tools?

## When to Show Details
- **Error output**: Show diagnostic information to help user fix problems
- **Debug flags**: `--verbose` or `--debug` can show implementation details
- **Help text**: Explanations belong in `--help`, not regular output
- **Documentation**: Complex explanations belong in docs, not command output

## Testing Output Design

- Test with real users when possible
- Ask "What would confuse someone new to this tool?"
- Verify output is scannable and actionable
- Ensure critical information is immediately visible
