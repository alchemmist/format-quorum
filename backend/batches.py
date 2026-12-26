"""Bounded suite execution. One budget for all phases/columns of a request."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar, copy_context

from fastapi import Request


MAX_CASES = 2_000
WORKERS = 4


class BatchLimit(RuntimeError):
    pass


class Budget:
    def __init__(self):
        self.deadline = time.monotonic() + 120
        self.cancelled = threading.Event()
        self.remaining = 32 * 1024 * 1024
        self.cells = MAX_CASES

    def check(self):
        if self.cancelled.is_set() or time.monotonic() >= self.deadline:
            raise BatchLimit("Run cancelled or timed out; try a smaller suite")


current_budget: ContextVar[Budget | None] = ContextVar("batch", default=None)
_pool = ThreadPoolExecutor(max_workers=WORKERS, thread_name_prefix="suite")
_slots = threading.BoundedSemaphore(4)


def run_cases(records, run):
    budget = current_budget.get() or Budget()
    budget.cells -= len(records)
    if budget.cells < 0:
        raise BatchLimit("Run exceeds 2,000 formatter calls")
    results = []
    for start in range(0, len(records), WORKERS):
        budget.check()
        tasks = [
            _pool.submit(copy_context().run, run, rec) for rec in records[start : start + WORKERS]
        ]
        for task in tasks:
            result = task.result()
            budget.check()
            budget.remaining -= sum(len(v.encode()) for v in result.values() if isinstance(v, str))
            if budget.remaining < 0:
                raise BatchLimit("Run output exceeds 32 MiB")
            results.append(result)
    return results


async def execute(request: Request, fn, body):
    if not _slots.acquire(blocking=False):
        raise BatchLimit("All suite workers busy; retry later")
    budget = Budget()

    def work():
        token = current_budget.set(budget)
        try:
            return fn(body)
        finally:
            current_budget.reset(token)
            _slots.release()

    task = asyncio.create_task(asyncio.to_thread(work))
    try:
        while not task.done():
            await asyncio.wait([task], timeout=0.25)
            if not task.done() and await request.is_disconnected():
                budget.cancelled.set()
        return await task
    finally:
        budget.cancelled.set()
