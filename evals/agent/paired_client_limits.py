"""How long each part of a contained trial may take, in seconds.

The agent's own limit is `agentSeconds` in the reviewed settings: the frozen plan's, one number for both clients and
both arms. Every limit around it is derived here, so raising it raises them and none can end an attempt early.
"""
from dataclasses import dataclass

from paired_client_hooks import DRAIN_TIMEOUT

SETUP = 300  # from the trial's first container to the client's launch, checked then: a slower setup starts no client
READ = 60  # each of the three reads from the agent container once the client has ended
CLEANUP = 3 * READ + 2 * DRAIN_TIMEOUT + 100  # those, both servers answering their last requests, stopping the service


@dataclass(frozen=True)
class Limits:
    agent: int

    @property
    def trusted(self):
        """The trusted side starts during the setup and ends with the cleanup."""
        return SETUP + self.agent + CLEANUP

    @property
    def containers(self):
        """They start before the trusted side, by at most the setup, and must outlast it."""
        return SETUP + self.trusted

    def record(self):
        return dict(agent=self.agent, trusted=self.trusted, containers=self.containers)
