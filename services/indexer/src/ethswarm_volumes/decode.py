"""The web3 decode layer: raw logs -> ``EventLogRow`` (``docs/ARCHITECTURE.md`` §2).

The *mechanical* ABI decode (topics/data split, field order, types) is delegated to a
trusted ABI library (web3.py's public ``ContractEvent.process_log``) driven by the
**compiled contract ABI** — see ``ARCHITECTURE.md`` §2 for the build dependency that
implies. Nothing bespoke there.

The bespoke, tested part is :func:`map_event_args` — a per-version mapping from the
library's decoded event (ABI param names, raw enum ints) to our ``event_log`` ``args``
shape (snake_case keys, enum names). That mapping is the only thing the decode unit tests
target; everything else rides on the library and is checked end-to-end by the contract
fixtures.

Decode is per-log: each :func:`decode_log` yields one :class:`~ethswarm_volumes.model.EventLogRow`.
The rows land in the per-event-type ``event_log`` (``EventLog.from_rows``;
``docs/data-model/event-log.md``), grouped by ``event_name`` — this layer does no merging.

The event ABIs below are the **version-pinned reference data** the architecture calls a
build dependency: they are the events ABI of the *deployed* ``VolumeRegistry`` for each
``registry_version`` plus the ERC-20 ``Transfer`` of the BZZ token (the fee leg). Pinning
them per ``registry_version`` keeps the package self-contained — the decode is still
mechanical, driven by these ABIs. Each pin is cross-checked against the ABI of the
deployed contract the test harness deploys for that ``registry_version`` (``test_decoder``).
"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from hexbytes import HexBytes
from web3 import Web3

from .model import DeploymentId, EventLogRow

# ---------------------------------------------------------------------------
# Version-pinned reference data
# ---------------------------------------------------------------------------

#: The deployed ``VolumeRegistry`` (v1) events ABI, verbatim, plus the
#: ERC-20 ``Transfer`` ABI used to decode the captured BZZ fee leg. Driving
#: web3's event decoder with these is the whole of the mechanical decode.
_V1_EVENT_ABIS: list[dict[str, Any]] = [
    {
        "type": "event",
        "name": "AccountActivated",
        "anonymous": False,
        "inputs": [
            {"name": "owner", "type": "address", "indexed": True},
            {"name": "payer", "type": "address", "indexed": True},
        ],
    },
    {
        "type": "event",
        "name": "AccountRevoked",
        "anonymous": False,
        "inputs": [
            {"name": "owner", "type": "address", "indexed": True},
            {"name": "payer", "type": "address", "indexed": True},
            {"name": "revoker", "type": "address", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "PayerDesignated",
        "anonymous": False,
        "inputs": [
            {"name": "owner", "type": "address", "indexed": True},
            {"name": "payer", "type": "address", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "Toppedup",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "amount", "type": "uint256", "indexed": False},
            {"name": "newNormalisedBalance", "type": "uint256", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "TopupSkipped",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "reason", "type": "uint8", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "VolumeCreated",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "owner", "type": "address", "indexed": True},
            {"name": "chunkSigner", "type": "address", "indexed": False},
            {"name": "depth", "type": "uint8", "indexed": False},
            {"name": "ttlExpiry", "type": "uint64", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "VolumeOwnershipTransferred",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "from", "type": "address", "indexed": True},
            {"name": "to", "type": "address", "indexed": True},
        ],
    },
    {
        "type": "event",
        "name": "VolumeRetired",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "reason", "type": "uint8", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "Transfer",  # ERC-20 (BZZ token); the captured fee leg
        "anonymous": False,
        "inputs": [
            {"name": "from", "type": "address", "indexed": True},
            {"name": "to", "type": "address", "indexed": True},
            {"name": "value", "type": "uint256", "indexed": False},
        ],
    },
]

#: ``VolumeRetired.reason`` enum -> name (contract constants ``REASON_*``).
_V1_RETIRE_REASONS: dict[int, str] = {
    1: "OwnerDeleted",
    2: "VolumeExpired",
    3: "BatchDied",
    4: "DepthChanged",
    5: "BatchOwnerMismatch",
}

#: ``TopupSkipped.reason`` enum -> name (contract constants ``SKIP_*``).
_V1_SKIP_REASONS: dict[int, str] = {
    1: "NoAuth",
    2: "PaymentFailed",
}

#: Per-event enum decoders, keyed ``(event_name, arg_key)`` -> ``int -> name``.
_V1_ENUMS: dict[tuple[str, str], dict[int, str]] = {
    ("VolumeRetired", "reason"): _V1_RETIRE_REASONS,
    ("TopupSkipped", "reason"): _V1_SKIP_REASONS,
}

#: v2-rc1 (first v2 release candidate, Sepolia): v1 minus ``VolumeOwnershipTransferred``
#: — v2 removed ownership transfer and changed nothing else on the indexer-visible surface
#: (other events, their ABIs and the ``REASON_*`` / ``SKIP_*`` constants are unchanged).
_V2_RC1_EVENT_ABIS: list[dict[str, Any]] = [
    abi for abi in _V1_EVENT_ABIS if abi["name"] != "VolumeOwnershipTransferred"
]

#: v2-rc3 (Sepolia): volume IDs are no longer batch IDs, so ``VolumeCreated`` gains an
#: indexed ``batchId`` (a new signature, hence a new topic0), and the new
#: ``VolumeImported`` admits a volume wrapping an existing Postage batch (``registerVolume``
#: / ``importVolume``). The reason codes became Solidity enums whose unused ``None = 0``
#: keeps every emitted value equal to its old code, so the enum tables are unchanged.
_V2_RC3_EVENT_ABIS: list[dict[str, Any]] = [
    abi for abi in _V2_RC1_EVENT_ABIS if abi["name"] != "VolumeCreated"
] + [
    {
        "type": "event",
        "name": "VolumeCreated",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "owner", "type": "address", "indexed": True},
            {"name": "batchId", "type": "bytes32", "indexed": True},
            {"name": "chunkSigner", "type": "address", "indexed": False},
            {"name": "depth", "type": "uint8", "indexed": False},
            {"name": "ttlExpiry", "type": "uint64", "indexed": False},
        ],
    },
    {
        "type": "event",
        "name": "VolumeImported",
        "anonymous": False,
        "inputs": [
            {"name": "volumeId", "type": "bytes32", "indexed": True},
            {"name": "owner", "type": "address", "indexed": True},
            {"name": "batchId", "type": "bytes32", "indexed": True},
            {"name": "chunkSigner", "type": "address", "indexed": False},
            {"name": "depth", "type": "uint8", "indexed": False},
            {"name": "ttlExpiry", "type": "uint64", "indexed": False},
            {"name": "normalisedBalance", "type": "uint256", "indexed": False},
        ],
    },
]

#: The release after v2-rc3 (ADR-0007): ``trigger`` skips an unknown or retired volume with
#: ``TopupSkipped`` instead of reverting, so the skip reasons gain ``NotFound`` and
#: ``NotActive``. The events ABIs are v2-rc3's.
_V2_RC4_SKIP_REASONS: dict[int, str] = {
    **_V1_SKIP_REASONS,
    3: "NotFound",
    4: "NotActive",
}
_V2_RC4_ENUMS: dict[tuple[str, str], dict[int, str]] = {
    **_V1_ENUMS,
    ("TopupSkipped", "reason"): _V2_RC4_SKIP_REASONS,
}

#: All version-specific reference data, keyed by ``registry_version``. Adding a key here
#: is the act that makes a contract version *supported* — the single claim site gating
#: registration (ADR-0011). A release with an unchanged indexer surface aliases its
#: predecessor's entry.
_VERSIONS = {
    "v1": {"abis": _V1_EVENT_ABIS, "enums": _V1_ENUMS},
    "v2-rc1": {"abis": _V2_RC1_EVENT_ABIS, "enums": _V1_ENUMS},
    # Same source as v2-rc1; only the constructor's graceBlocks differs.
    "v2-rc2": {"abis": _V2_RC1_EVENT_ABIS, "enums": _V1_ENUMS},
    "v2-rc3": {"abis": _V2_RC3_EVENT_ABIS, "enums": _V1_ENUMS},
    "v2-rc4": {"abis": _V2_RC3_EVENT_ABIS, "enums": _V2_RC4_ENUMS},
    # Same source as v2-rc4; only the compiler and the constructor arguments differ.
    "v2": {"abis": _V2_RC3_EVENT_ABIS, "enums": _V2_RC4_ENUMS},
}


def supported_versions() -> frozenset[str]:
    """The ``registry_version`` values this package build can decode."""
    return frozenset(_VERSIONS)


_W3 = Web3()


def _event_signature(event_abi: dict[str, Any]) -> str:
    """The canonical event signature, e.g. ``Transfer(address,address,uint256)``."""
    types = ",".join(i["type"] for i in event_abi["inputs"])
    return f"{event_abi['name']}({types})"


def _topic_index(registry_version: str) -> dict[bytes, tuple[dict[str, Any], Any]]:
    """``topic0`` (32 raw bytes) -> ``(event ABI, ContractEvent decoder)``, per version.

    The decoders come from an address-less contract factory over the version's pinned
    ABIs — web3's public decode surface (``ContractEvent.process_log``).
    """
    abis = _VERSIONS[registry_version]["abis"]
    events = _W3.eth.contract(abi=abis).events
    return {bytes(Web3.keccak(text=_event_signature(a))): (a, events[a["name"]]()) for a in abis}


#: Memoised ``topic0 -> (event ABI, decoder)`` index per registry version.
_TOPIC_INDEX: dict[str, dict[bytes, tuple[dict[str, Any], Any]]] = {
    v: _topic_index(v) for v in _VERSIONS
}

#: ``camelCase`` / ``PascalCase`` -> ``snake_case`` for ABI param names.
_CAMEL_RE = re.compile(r"(?<!^)(?=[A-Z])")


def _snake(name: str) -> str:
    """ABI param name (camelCase) -> our ``args`` key (snake_case).

    ``volumeId`` -> ``volume_id``, ``chunkSigner`` -> ``chunk_signer``,
    ``newNormalisedBalance`` -> ``new_normalised_balance``; already-snake names
    (``from``, ``owner``, ``value``) pass through unchanged.
    """
    return _CAMEL_RE.sub("_", name).lower()


def _normalize_value(abi_type: str, value: Any) -> Any:
    """Normalize one decoded value to the web3-free ``args`` representation.

    Addresses are lowercased hex; ``bytes*`` become ``0x``-prefixed hex strings; numeric
    and boolean types are kept as the faithful integer/bool the library produced.
    """
    if abi_type == "address":
        return value.lower()
    if abi_type.startswith("bytes"):
        return "0x" + bytes(value).hex()
    return value


def map_event_args(
    event_name: str, abi_args: dict[str, Any], *, registry_version: str
) -> dict[str, Any]:
    """Map a library-decoded event's args to the ``event_log`` ``args`` representation.

    Two transforms, both version-specific reference data:

    - **Key rename**: ABI param names (camelCase) -> our keys (snake_case), e.g.
      ``chunkSigner`` -> ``chunk_signer``, ``newNormalisedBalance`` -> ``new_normalised_balance``.
    - **Enum -> name**: integer enum values -> their names, e.g. ``VolumeRetired.reason``
      ``3`` -> ``"BatchDied"``, ``TopupSkipped.reason`` ``1`` -> ``"NoAuth"``.

    Addresses are already lowercased and amounts are the faithful integer atomic value —
    neither is transformed here (that happens during the mechanical decode).
    """
    enums = _VERSIONS[registry_version]["enums"]
    out: dict[str, Any] = {}
    for abi_key, value in abi_args.items():
        key = _snake(abi_key)
        enum = enums.get((event_name, key))
        out[key] = enum[value] if enum is not None else value
    return out


class MissingBlockTimestampError(ValueError):
    """The RPC endpoint returned a log without ``blockTimestamp``."""


def log_timestamp(raw_log: dict[str, Any]) -> datetime:
    """The UTC block timestamp carried on the log itself (``blockTimestamp``).

    The field is part of the execution-apis Log object (ethereum/execution-apis#639) and is
    served by every mainstream client (geth, Nethermind, Reth, Erigon, Besu, anvil), so the
    indexer reads it rather than resolving each block with ``eth_getBlockByNumber``. There
    is deliberately no fallback: a node that omits it is too old to index against.
    """
    value = raw_log.get("blockTimestamp")
    if value is None:
        raise MissingBlockTimestampError(
            "the RPC endpoint returned a log without blockTimestamp; use a node that"
            " implements the current execution-apis Log object (ethereum/execution-apis#639)"
        )
    seconds = int(value, 16) if isinstance(value, str) else int(value)
    return datetime.fromtimestamp(seconds, tz=timezone.utc)


def decode_log(
    raw_log: dict[str, Any],
    *,
    deployment_id: DeploymentId,
    registry_version: str,
) -> EventLogRow:
    """Decode one raw log into a web3-free :class:`EventLogRow`.

    Mechanical ABI decode (library + compiled ABI) to recover ``event_name`` and the
    ABI-named args, then :func:`map_event_args` to the ``event_log`` representation.
    ``block_ts`` comes from the log's own ``blockTimestamp`` (:func:`log_timestamp`).
    """
    topic0 = bytes(HexBytes(raw_log["topics"][0]))
    event_abi, decoder = _TOPIC_INDEX[registry_version][topic0]
    decoded = decoder.process_log(raw_log)

    abi_args = {
        i["name"]: _normalize_value(i["type"], decoded["args"][i["name"]])
        for i in event_abi["inputs"]
    }
    args = map_event_args(decoded["event"], abi_args, registry_version=registry_version)

    return EventLogRow(
        deployment_id=deployment_id,
        block_number=int(raw_log["blockNumber"]),
        block_ts=log_timestamp(raw_log),
        tx_hash="0x" + bytes(HexBytes(raw_log["transactionHash"])).hex(),
        tx_index=int(raw_log["transactionIndex"]),
        log_index=int(raw_log["logIndex"]),
        emitter=raw_log["address"].lower(),
        event_name=decoded["event"],
        args=args,
    )
