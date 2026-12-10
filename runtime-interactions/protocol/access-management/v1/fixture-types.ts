// Generated shape proof; semantic validation remains mandatory.
import type { AccessRequest } from './AccessRequest.js';
import type { AccessSnapshot } from './AccessSnapshot.js';
import type { AccessState } from './AccessState.js';
import type { PendingAccessList } from './PendingAccessList.js';
export const requests = [
  {
    "area": "keys",
    "kind": "snapshot"
  },
  {
    "area": "machines",
    "kind": "snapshot"
  },
  {
    "area": "sudo",
    "kind": "snapshot"
  },
  {
    "expected": "fixture-r1",
    "key_ids": [
      "fixture-a",
      "fixture-b"
    ],
    "kind": "keys_load",
    "ttl_seconds": 900
  },
  {
    "expected": "fixture-r1",
    "key_ids": [
      "fixture-a"
    ],
    "kind": "keys_unload"
  },
  {
    "expected": "fixture-r1",
    "kind": "sudo_policy",
    "ttl_seconds": 300,
    "turns": 4
  },
  {
    "expected": "fixture-r1",
    "kind": "sudo_forget",
    "scope_ids": [
      "fixture-local"
    ]
  },
  {
    "expected": "fixture-r1",
    "kind": "sudo_grant",
    "ttl_seconds": 900,
    "turns": 0
  },
  {
    "area": "credentials",
    "kind": "snapshot"
  },
  {
    "expected": "fixture-r1",
    "kind": "credentials_provide",
    "name": "FIXTURE_API_KEY",
    "ttl_seconds": null
  },
  {
    "expected": "fixture-r1",
    "kind": "credentials_provide",
    "name": "FIXTURE_API_KEY",
    "ttl_seconds": 600
  },
  {
    "credential_ids": [
      "fixture-grant-1"
    ],
    "expected": "fixture-r1",
    "kind": "credentials_forget"
  }
] satisfies AccessRequest[];
export const snapshots = [
  {
    "default_ttl_seconds": 900,
    "keys": [
      {
        "comment": "synthetic",
        "expires_at_ms": null,
        "fingerprint": "SHA256:fixture",
        "id": "fixture-a",
        "loaded": false,
        "locked": true,
        "managed": false,
        "name": "fixture",
        "path": "/synthetic/fixture"
      }
    ],
    "kind": "keys",
    "revision": "fixture-r1",
    "writable": true
  },
  {
    "complete": true,
    "kind": "machines",
    "machines": [
      {
        "hostname": "fixture.invalid",
        "id": "fixture-m1",
        "identity_files": [],
        "name": "fixture",
        "port": 22,
        "user": ""
      }
    ],
    "revision": "fixture-r1"
  },
  {
    "kind": "sudo",
    "revision": "fixture-r1",
    "scopes": [],
    "ttl_seconds": 300,
    "turns": 0
  },
  {
    "credentials": [],
    "kind": "credentials",
    "revision": "fixture-r1",
    "writable": true
  },
  {
    "credentials": [
      {
        "expires_at_ms": null,
        "id": "fixture-grant-1",
        "name": "FIXTURE_API_KEY"
      },
      {
        "expires_at_ms": 1795341660000,
        "id": "fixture-grant-2",
        "name": "FIXTURE_TOKEN"
      }
    ],
    "kind": "credentials",
    "revision": "fixture-r1",
    "writable": true
  }
] satisfies AccessSnapshot[];
export const state = {version:1,availability:'ready',generation:'fixture-g',operation_id:null,pending:false,result:null} satisfies AccessState;
export const pending = [
  {
    "items": [],
    "version": 1
  },
  {
    "items": [
      {
        "created_at_ms": 1000,
        "expires_at_ms": 601000,
        "id": "fixture-wait-1",
        "reason": "Restart the fixture service",
        "steps": [
          {
            "area": "keys",
            "label": "SSH key for fixture-box",
            "state": "waiting"
          },
          {
            "area": "sudo",
            "label": "sudo password for fixture-box",
            "state": "waiting"
          }
        ],
        "subject": "sudo on fixture-box"
      }
    ],
    "version": 1
  },
  {
    "items": [
      {
        "created_at_ms": 1000,
        "expires_at_ms": 601000,
        "id": "fixture-wait-1",
        "reason": "Restart the fixture service",
        "steps": [
          {
            "area": "keys",
            "label": "SSH key for fixture-box",
            "state": "done"
          },
          {
            "area": "sudo",
            "label": "sudo password for fixture-box",
            "state": "waiting"
          }
        ],
        "subject": "sudo on fixture-box"
      }
    ],
    "version": 1
  },
  {
    "items": [
      {
        "created_at_ms": 1000,
        "expires_at_ms": 3601000,
        "id": "fixture-wait-2",
        "reason": "",
        "steps": [
          {
            "area": "credentials",
            "label": "FIXTURE_API_KEY",
            "state": "waiting"
          }
        ],
        "subject": "Task credential"
      }
    ],
    "version": 1
  }
] satisfies PendingAccessList[];
