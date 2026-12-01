#!/usr/bin/env python3
"""
Build cdp/nifi/flow-definition.json: the NiFi flow that carries the
generator's change feed into Kafka.

    python3 cdp/nifi/build_flow.py            # writes flow-definition.json
    python3 cdp/nifi/build_flow.py --check    # exits 1 if the file is stale

The flow is generated rather than exported from a canvas so it can be reviewed
as code and rebuilt identically: component ids are UUIDv5 of their names.

  Poll (GenerateFlowFile, 1 s, primary node)
    -> Fetch changes (InvokeHTTP GET /api/export/next)
    -> Has changes? (RouteOnAttribute: status 200)
    -> Publish to Kafka (PublishKafka, one message per row, keyed by _key,
       topic #{kafka.topic.prefix}.<x-export-topic>)
    -> Commit cursor (InvokeHTTP POST /api/export/commit)
    -> More waiting? (RouteOnAttribute: x-export-more) -> back to Fetch

A failed publish or commit is dropped on purpose: the generator leases each
batch and hands it out again when the lease lapses, so the generator, not
NiFi's queues, is the source of truth for what has been delivered.

Targets Apache NiFi 2.x as shipped by Cloudera DataFlow. The Kafka connection
uses the "Default NiFi SSL Context Service", which DataFlow creates in every
deployment with the CDP environment's truststore.
"""

import argparse
import json
import sys
import uuid
from pathlib import Path

NIFI_VERSION = "2.6.0"
FLOW_NAME = "Theme Park Ingest"
PARAMETER_CONTEXT = "themepark-ingest"
NAMESPACE = uuid.UUID("6f0c3b0e-1a2b-4c3d-9e8f-7a6b5c4d3e2f")


def here():
    # Without __file__ (a notebook kernel), look from the working directory.
    f = globals().get("__file__")
    if f:
        return Path(f).resolve().parent
    for c in (Path.cwd(), Path.cwd() / "cdp" / "nifi",
              Path.cwd() / "theme-park-application" / "cdp" / "nifi"):
        if (c / "flow-definition.json").exists():
            return c.resolve()
    return Path.cwd()


OUT = here() / "flow-definition.json"

PARAMETERS = [
    ("generator.url", False, "https://generator.example.com",
     "Base URL of the data generator, without a trailing slash."),
    ("generator.ingest.token", True, None,
     "GENERATOR_INGEST_TOKEN: read access to the generator's change feed only."),
    ("export.consumer", False, "cdf",
     "Cursor name on the generator. A new name starts from the beginning."),
    ("export.batch.size", False, "5000", "Rows per request (the generator caps it)."),
    ("kafka.brokers", False, None, "Kafka bootstrap servers, host:9093,host:9093."),
    ("kafka.topic.prefix", False, "themepark", "Topics are <prefix>.<table-with-dashes>."),
    ("kafka.security.protocol", False, "SASL_SSL", "SASL_SSL for CDP Streams Messaging."),
    ("kafka.sasl.mechanism", False, "PLAIN", "PLAIN with the CDP workload user."),
    ("cdp.workload.user", False, None, "CDP workload user with produce rights on the topics."),
    ("cdp.workload.password", True, None, "That user's workload password."),
]


def uid(name):
    return str(uuid.uuid5(NAMESPACE, name))


GROUP_ID = uid("group")
SSL_SERVICE_NAME = "Default NiFi SSL Context Service"
SSL_SERVICE_ID = uid("external:" + SSL_SERVICE_NAME)


def bundle(artifact):
    return {"group": "org.apache.nifi", "artifact": artifact, "version": NIFI_VERSION}


def descriptor(name, *, service=False, sensitive=False, dynamic=False):
    return {"name": name, "displayName": name, "identifiesControllerService": service,
            "sensitive": sensitive, "dynamic": dynamic}


def processor(name, ptype, artifact, x, y, properties, *, schedule="0 sec", primary=False,
              terminate=(), tasks=1, descriptors=None, comments=""):
    return {
        "identifier": uid(name),
        "instanceIdentifier": uid("instance:" + name),
        "name": name,
        "comments": comments,
        "position": {"x": float(x), "y": float(y)},
        "type": ptype,
        "bundle": bundle(artifact),
        "properties": properties,
        "propertyDescriptors": descriptors or {},
        "style": {},
        "schedulingPeriod": schedule,
        "schedulingStrategy": "TIMER_DRIVEN",
        "executionNode": "PRIMARY" if primary else "ALL",
        "penaltyDuration": "30 sec",
        "yieldDuration": "1 sec",
        "bulletinLevel": "WARN",
        "runDurationMillis": 0,
        "concurrentlySchedulableTaskCount": tasks,
        "autoTerminatedRelationships": sorted(terminate),
        "scheduledState": "ENABLED",
        "retryCount": 10,
        "retriedRelationships": [],
        "backoffMechanism": "PENALIZE_FLOWFILE",
        "maxBackoffPeriod": "10 mins",
        "componentType": "PROCESSOR",
        "groupIdentifier": GROUP_ID,
    }


def service(name, stype, artifact, api, api_artifact, properties, descriptors=None):
    return {
        "identifier": uid(name),
        "instanceIdentifier": uid("instance:" + name),
        "name": name,
        "comments": "",
        "type": stype,
        "bundle": bundle(artifact),
        "properties": properties,
        "propertyDescriptors": descriptors or {},
        "controllerServiceApis": [{"type": api, "bundle": bundle(api_artifact)}],
        "scheduledState": "ENABLED",
        "bulletinLevel": "WARN",
        "componentType": "CONTROLLER_SERVICE",
        "groupIdentifier": GROUP_ID,
    }


def connection(source, dest, relationships, *, threshold=10000, name=""):
    end = lambda p: {"id": p["identifier"], "type": "PROCESSOR", "groupId": GROUP_ID,
                     "name": p["name"], "comments": ""}
    return {
        "identifier": uid(f"conn:{source['name']}->{dest['name']}:{','.join(relationships)}"),
        "instanceIdentifier": uid(f"instance:conn:{source['name']}->{dest['name']}"),
        "name": name,
        "source": end(source),
        "destination": end(dest),
        "labelIndex": 1,
        "zIndex": 0,
        "selectedRelationships": relationships,
        "backPressureObjectThreshold": threshold,
        "backPressureDataSizeThreshold": "1 GB",
        "flowFileExpiration": "0 sec",
        "prioritizers": [],
        "bends": [],
        "loadBalanceStrategy": "DO_NOT_LOAD_BALANCE",
        "partitioningAttribute": "",
        "loadBalanceCompression": "DO_NOT_COMPRESS",
        "componentType": "CONNECTION",
        "groupIdentifier": GROUP_ID,
    }


def build():
    token_header = {"X-Generator-Token": "#{generator.ingest.token}"}
    token_descriptor = {"X-Generator-Token": descriptor("X-Generator-Token", sensitive=True, dynamic=True)}
    http_common = {
        "HTTP/2 Disabled": "False",
        "Connection Timeout": "10 secs",
        "Socket Read Timeout": "60 secs",
        "Socket Write Timeout": "30 secs",
        "Request Date Header Enabled": "True",
        "Response Redirects Enabled": "False",
        "Request User-Agent": "themepark-nifi-ingest",
    }

    reader = service(
        "Change rows (JSON reader)", "org.apache.nifi.json.JsonTreeReader",
        "nifi-record-serialization-services-nar",
        "org.apache.nifi.serialization.RecordReaderFactory", "nifi-standard-services-api-nar",
        {"schema-access-strategy": "infer-schema", "starting-field-strategy": "ROOT_NODE"})
    writer = service(
        "Change rows (JSON writer)", "org.apache.nifi.json.JsonRecordSetWriter",
        "nifi-record-serialization-services-nar",
        "org.apache.nifi.serialization.RecordSetWriterFactory", "nifi-standard-services-api-nar",
        {"Schema Write Strategy": "no-schema", "schema-access-strategy": "inherit-record-schema",
         "Pretty Print JSON": "false", "suppress-nulls": "never-suppress",
         "output-grouping": "output-oneline", "compression-format": "none"})
    kafka = service(
        "Kafka (CDP Streams Messaging)", "org.apache.nifi.kafka.service.Kafka3ConnectionService",
        "nifi-kafka-3-service-nar",
        "org.apache.nifi.kafka.service.api.KafkaConnectionService", "nifi-kafka-service-api-nar",
        {"bootstrap.servers": "#{kafka.brokers}",
         "security.protocol": "#{kafka.security.protocol}",
         "sasl.mechanism": "#{kafka.sasl.mechanism}",
         "sasl.username": "#{cdp.workload.user}",
         "sasl.password": "#{cdp.workload.password}",
         "SSL Context Service": SSL_SERVICE_ID,
         "max.block.ms": "30 sec",
         "ack.wait.time": "30 sec"},
        {"SSL Context Service": descriptor("SSL Context Service", service=True),
         "sasl.password": descriptor("sasl.password", sensitive=True)})

    poll = processor(
        "Poll", "org.apache.nifi.processors.standard.GenerateFlowFile", "nifi-standard-nar",
        0, 0, {"File Size": "0B", "Batch Size": "1", "Data Format": "Text", "Unique FlowFiles": "false"},
        schedule="1 sec", primary=True,
        comments="Asks the generator for changes once a second; the loop below drains a backlog faster.")
    fetch = processor(
        "Fetch changes", "org.apache.nifi.processors.standard.InvokeHTTP", "nifi-standard-nar",
        0, 250, {**http_common, **token_header,
                 "HTTP Method": "GET",
                 "HTTP URL": "#{generator.url}/api/export/next?consumer=#{export.consumer}&limit=#{export.batch.size}",
                 "Request Body Enabled": "false",
                 "Response Generation Required": "false"},
        terminate=("Original", "Failure", "No Retry", "Retry"),
        descriptors=token_descriptor,
        comments="200: a JSON array of rows, described by the x-export-* headers. 204: nothing new.")
    changed = processor(
        "Has changes", "org.apache.nifi.processors.standard.RouteOnAttribute", "nifi-standard-nar",
        0, 500, {"Routing Strategy": "Route to Property name",
                 "changes": "${invokehttp.status.code:equals(200)}"},
        terminate=("unmatched",))
    publish = processor(
        "Publish to Kafka", "org.apache.nifi.kafka.processors.PublishKafka", "nifi-kafka-nar",
        0, 750, {"Kafka Connection Service": kafka["identifier"],
                 "Topic Name": "#{kafka.topic.prefix}.${'x-export-topic'}",
                 "Failure Strategy": "Route to Failure",
                 "acks": "all",
                 "compression.type": "lz4",
                 "max.request.size": "4 MB",
                 "Transactions Enabled": "false",
                 "Record Reader": reader["identifier"],
                 "Record Writer": writer["identifier"],
                 "Publish Strategy": "USE_VALUE",
                 "Message Key Field": "_key"},
        terminate=("failure",), tasks=2,
        descriptors={k: descriptor(k, service=True) for k in ("Kafka Connection Service", "Record Reader", "Record Writer")},
        comments="One message per row. A failed batch is not committed and comes back when its lease lapses.")
    commit = processor(
        "Commit cursor", "org.apache.nifi.processors.standard.InvokeHTTP", "nifi-standard-nar",
        0, 1000, {**http_common, **token_header,
                  "HTTP Method": "POST",
                  "HTTP URL": ("#{generator.url}/api/export/commit?consumer=#{export.consumer}"
                               "&table=${'x-export-table'}&cursor=${'x-export-cursor'}"),
                  "Request Body Enabled": "false",
                  "Response Body Ignored": "true"},
        terminate=("Response", "Failure", "No Retry", "Retry"),
        descriptors=token_descriptor,
        comments="Advances the cursor only after Kafka acknowledged every row.")
    more = processor(
        "More waiting", "org.apache.nifi.processors.standard.RouteOnAttribute", "nifi-standard-nar",
        450, 1000, {"Routing Strategy": "Route to Property name",
                    "more": "${'x-export-more':equals('true')}"},
        terminate=("unmatched",),
        comments="A full batch means a backlog: fetch again now instead of waiting for the next poll.")

    processors = [poll, fetch, changed, publish, commit, more]
    connections = [
        connection(poll, fetch, ["success"], threshold=1),
        connection(fetch, changed, ["Response"]),
        connection(changed, publish, ["changes"]),
        connection(publish, commit, ["success"]),
        connection(commit, more, ["Original"]),
        connection(more, fetch, ["more"], threshold=2),
    ]

    contents = {
        "identifier": GROUP_ID,
        "instanceIdentifier": uid("instance:group"),
        "name": FLOW_NAME,
        "comments": ("Generator change feed -> Kafka. Built by cdp/nifi/build_flow.py; "
                     "see cdp/nifi/README.md."),
        "position": {"x": 0.0, "y": 0.0},
        "processGroups": [],
        "remoteProcessGroups": [],
        "processors": processors,
        "inputPorts": [],
        "outputPorts": [],
        "connections": connections,
        "labels": [],
        "funnels": [],
        "controllerServices": [reader, writer, kafka],
        "parameterContextName": PARAMETER_CONTEXT,
        "defaultFlowFileExpiration": "0 sec",
        "defaultBackPressureObjectThreshold": 10000,
        "defaultBackPressureDataSizeThreshold": "1 GB",
        "scheduledState": "ENABLED",
        "executionEngine": "INHERITED",
        "maxConcurrentTasks": 1,
        "statelessFlowTimeout": "1 min",
        "flowFileConcurrency": "UNBOUNDED",
        "flowFileOutboundPolicy": "STREAM_WHEN_AVAILABLE",
        "componentType": "PROCESS_GROUP",
    }
    return {
        "flowContents": contents,
        "externalControllerServices": {
            SSL_SERVICE_ID: {"identifier": SSL_SERVICE_ID, "name": SSL_SERVICE_NAME},
        },
        "parameterContexts": {
            PARAMETER_CONTEXT: {
                "name": PARAMETER_CONTEXT,
                "parameters": [
                    {"name": n, "description": d, "sensitive": s, "provided": False,
                     "value": None if s else v}
                    for n, s, v, d in PARAMETERS
                ],
                "inheritedParameterContexts": [],
                "componentType": "PARAMETER_CONTEXT",
            },
        },
        "flowEncodingVersion": "1.0",
        "parameterProviders": {},
        "latest": False,
    }


def render():
    return json.dumps(build(), indent=2, sort_keys=False) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="fail if flow-definition.json is stale")
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args()
    text = render()
    if args.check:
        current = args.out.read_text() if args.out.exists() else ""
        if current != text:
            print(f"{args.out} is stale: run python3 {OUT.parent / 'build_flow.py'}", file=sys.stderr)
            return 1
        print(f"{args.out} is current")
        return 0
    args.out.write_text(text)
    print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
