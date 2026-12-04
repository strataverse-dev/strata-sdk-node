# Conformance cases

Every Strata SDK passes the same cases, against a fake ingestion server. They pin down the behaviour you can count on:
batching, retries, the bounded queue, sampling and trace correlation. The test runner of this repository reads every
`*.json` file here.
