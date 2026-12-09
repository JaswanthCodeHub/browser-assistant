FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

COPY requirements.txt requirements.lock.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements.lock.txt

COPY main.py workspace_server.py code_contract.py local_security.py vision_images.py journal.py agentic_memory.py agentic_planner.py agentic_router.py agentic_verifier.py agentic_orchestrator.py agentic_transport.py agentic_mcp.py erp_store.py erp_extractor.py mobile_qr.py web_push_crypto.py mobile_push.py erp_mobile_router.py mobile_gateway.py journal_prompt.md journal_syllabus.json practice_quiz.html ./

EXPOSE 8000

CMD ["python", "main.py"]
