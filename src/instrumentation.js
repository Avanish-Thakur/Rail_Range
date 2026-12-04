"use strict";

const { NodeSDK } = require("@opentelemetry/sdk-node");
const {
  getNodeAutoInstrumentations
} = require("@opentelemetry/auto-instrumentations-node");
const {
  OTLPTraceExporter
} = require("@opentelemetry/exporter-trace-otlp-grpc");
const {
  resourceFromAttributes
} = require("@opentelemetry/resources");

const INSTANCE = process.env.API_INSTANCE || "local";

const traceExporter = new OTLPTraceExporter({
  url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    "http://otel-collector:4317"
});

const sdk = new NodeSDK({
  resource: resourceFromAttributes({
    "service.name": "rail-range",
    "service.namespace": "rail-range",
    "service.instance.id": INSTANCE,
    "deployment.environment": process.env.NODE_ENV || "development"
  }),
  traceExporter,
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-fs": {
        enabled: false
      }
    })
  ]
});

sdk.start();

console.log(
  `[OpenTelemetry] Initialized for ${INSTANCE}; exporter: otel-collector:4317`
);

async function shutdownTelemetry() {
  try {
    await sdk.shutdown();
    console.log("[OpenTelemetry] Shutdown complete");
  } catch (error) {
    console.error("[OpenTelemetry] Shutdown failed:", error);
  }
}

module.exports = { shutdownTelemetry };
