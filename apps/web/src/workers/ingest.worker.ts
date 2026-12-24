/// <reference lib="webworker" />
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  ingestDocument,
  ingestDocumentBundle,
  type IngestInput,
} from "@opendeepreview/core/ingest";
import type {
  IngestWorkerRequest,
  IngestWorkerResponse,
} from "./protocol.js";

function postMsg(msg: IngestWorkerResponse): void {
  self.postMessage(msg);
}

self.addEventListener("message", async (event: MessageEvent<IngestWorkerRequest>) => {
  const req = event.data;
  if (!req || req.type !== "ingest") return;

  try {
    postMsg({
      id: req.id,
      type: "progress",
      stage: "parsing",
      message: `Ingesting ${req.files.length} file(s)...`,
    });

    const inputs: IngestInput[] = req.files.map((f) => ({
      data: f.data,
      fileName: f.fileName,
      mimeType: f.mimeType,
      format: f.format,
      title: f.title,
    }));

    const options = {
      workerSrc: pdfWorkerUrl,
      bundleTitle: req.bundleTitle,
      bundleFileName: req.bundleFileName,
      docId: req.docId,
    };

    const doc =
      inputs.length === 1
        ? await ingestDocument(inputs[0], options)
        : await ingestDocumentBundle(inputs, options);

    postMsg({
      id: req.id,
      type: "result",
      doc,
    });
  } catch (err) {
    postMsg({
      id: req.id,
      type: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
