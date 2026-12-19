"""Vendored subset of the Agent Sandbox Protocol (ASP) reference implementation, for mt#5489.

Source: https://github.com/jjbuck/harbor, branch `asp-reference-implementation`, commit
25f11fcf4bd8565d78f225b5be16e4fd84d35e7b, `src/harbor/agents/hosted/` (Apache-2.0, see LICENSE). The only change
from the pinned files is the import prefix `harbor.agents.hosted` -> `feasibility.placement.asp_ref`;
PINNED.json records the sha256 of each original and test_placement.py re-derives it. Nothing here is installed
or imported by any operational runner. Modules NOT vendored, and why: task_fs.py needs fusepy and a privileged
FUSE mount; local_runtime.py, agent.py and broker.py depend on trial types that exist only in Harbor 0.22
(`LocalContainerAgentPlacement`), not in the Harbor 0.29.0 that evals/uv.lock pins.
"""
