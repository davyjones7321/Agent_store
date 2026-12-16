ARG PYTHON_IMAGE
FROM ${PYTHON_IMAGE}
WORKDIR /worker
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY eng.traineddata /worker/tessdata/eng.traineddata
RUN echo '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2  /worker/tessdata/eng.traineddata' | sha256sum -c -
COPY documents.py evidence.py extract.py worker.py ./
USER 65532:65532
ENTRYPOINT ["timeout", "--signal=KILL", "25s", "python", "-B", "/worker/worker.py", "--tessdata", "/worker/tessdata"]
