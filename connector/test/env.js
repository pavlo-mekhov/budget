// The connector's origin in the tests (connector/src/config.ts reads it as it loads): requests are made to it
// in-process, so nothing listens there.
process.env.CONNECTOR_ORIGIN = 'http://127.0.0.1:8787';
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-budget';
