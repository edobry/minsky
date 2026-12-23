"""mt#5488 OpenSandbox feasibility probe. See README.md."""
import os

# Harbor imports litellm, which otherwise tries to download its model-cost map at import time. Offline only.
os.environ.setdefault('LITELLM_LOCAL_MODEL_COST_MAP', 'True')
