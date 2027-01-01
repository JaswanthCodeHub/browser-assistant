FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

COPY requirements.txt requirements.lock.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements.lock.txt \
    && groupadd -r appuser \
    && useradd -r -g appuser -d /app -s /sbin/nologin appuser \
    && mkdir -p /data && chown appuser:appuser /data

COPY main.py study_tools.py gemini_client.py kev_client.py workspace_server.py code_contract.py coding_context.py local_security.py vision_images.py journal.py agentic_memory.py agentic_planner.py agentic_router.py agentic_verifier.py agentic_orchestrator.py agentic_transport.py agentic_mcp.py agentic_oauth.py omnimind_client.py omnimind_windows_bridge.mjs omnimind_atomic_move.py journal_prompt.md journal_syllabus.json practice_quiz.html ./

RUN chown -R appuser:appuser /app

USER appuser

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import http.client, os, sys; port = int((os.getenv('SERVER_PORT') or '').strip() or (os.getenv('PORT') or '').strip() or '8000'); c = http.client.HTTPConnection('127.0.0.1', port, timeout=3); c.request('GET', '/health'); r = c.getresponse(); sys.exit(0 if r.status in (200, 401) else 1)"

CMD ["python", "main.py"]
