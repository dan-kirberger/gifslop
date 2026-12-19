"""Tiny in-process job runner for slow work (exports)."""

import threading
import traceback
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass
class Job:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    status: str = "queued"  # queued | running | done | error
    progress: float = 0.0
    stage: str = ""
    error: str | None = None
    result: Any = None

    def to_dict(self) -> dict:
        return asdict(self)


_jobs: dict[str, Job] = {}
_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="job")
_lock = threading.Lock()


def submit(fn: Callable[[Job], Any]) -> Job:
    job = Job()
    with _lock:
        _jobs[job.id] = job
        # keep the table small
        if len(_jobs) > 200:
            for k in list(_jobs)[:50]:
                if _jobs[k].status in ("done", "error"):
                    del _jobs[k]

    def runner():
        job.status = "running"
        try:
            job.result = fn(job)
            job.progress = 1.0
            job.status = "done"
        except Exception as e:  # surfaced to the UI
            traceback.print_exc()
            job.error = str(e) or e.__class__.__name__
            job.status = "error"

    _pool.submit(runner)
    return job


def get(job_id: str) -> Job | None:
    return _jobs.get(job_id)
