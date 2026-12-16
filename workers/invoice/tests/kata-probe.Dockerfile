ARG PYTHON_IMAGE
FROM ${PYTHON_IMAGE}
COPY tests/kata_probe.py /probe.py
USER 65532:65532
ENTRYPOINT ["python", "-B", "/probe.py"]
