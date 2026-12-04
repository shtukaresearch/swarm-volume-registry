from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import verify_deployment  # noqa: E402
from deploy import load_profile  # noqa: E402

SEPOLIA_PROFILE = {
    "chain_id": 11155111,
    "postage_stamp": "0xcdfdC3752caaA826fE62531E0000C40546eC56A6",
    "bzz": "0x543dDb01Ba47acB11de34891cD86B675F04840db",
    "grace_blocks": 12,
    "bzz_permit_expiry": False,
    "deployment_network": "sepolia",
    "verifier": "etherscan",
    "verifier_api_key_env": "ETHERSCAN_API_KEY",
    "explorer_url": "https://sepolia.etherscan.io/address/{address}#code",
}

BLOCKSCOUT_PRO_URL = "https://api.blockscout.com/v2/api?chain_id=100"
GNOSIS_PROFILE = dict(
    SEPOLIA_PROFILE,
    chain_id=100,
    deployment_network="gnosis",
    verifier="blockscout",
    verifier_url=BLOCKSCOUT_PRO_URL,
    verifier_api_key_env="BLOCKSCOUT_API_KEY",
    explorer_url="https://gnosisscan.io/address/{address}",
)


class VerificationSettingsTests(unittest.TestCase):
    def test_loads_etherscan_settings_from_profile_and_environment(self) -> None:
        with patch.dict(os.environ, {"ETHERSCAN_API_KEY": "test-key"}):
            settings = verify_deployment.verification_settings("sepolia", SEPOLIA_PROFILE)

        self.assertEqual(settings["network"], "sepolia")
        self.assertEqual(settings["verifier"], "etherscan")
        self.assertEqual(settings["api_key_env"], "ETHERSCAN_API_KEY")

    def test_requires_configured_api_key_environment_variable(self) -> None:
        with (
            patch.dict(os.environ, {}, clear=True),
            self.assertRaisesRegex(SystemExit, "ETHERSCAN_API_KEY must be set"),
        ):
            verify_deployment.verification_settings("sepolia", SEPOLIA_PROFILE)

    def test_requires_blockscout_url(self) -> None:
        profile = dict(GNOSIS_PROFILE)
        profile.pop("verifier_url")

        with (
            patch.dict(os.environ, {"BLOCKSCOUT_API_KEY": "test-key"}),
            self.assertRaisesRegex(SystemExit, "must configure verifier_url"),
        ):
            verify_deployment.verification_settings("gnosis", profile)

    def test_loads_blockscout_pro_settings_from_profile_and_environment(self) -> None:
        with patch.dict(os.environ, {"BLOCKSCOUT_API_KEY": "test-key"}):
            settings = verify_deployment.verification_settings("gnosis", GNOSIS_PROFILE)

        self.assertEqual(settings["verifier"], "blockscout")
        self.assertEqual(settings["verifier_url"], BLOCKSCOUT_PRO_URL)
        self.assertEqual(settings["api_key_env"], "BLOCKSCOUT_API_KEY")

    def test_blockscout_does_not_fall_back_to_etherscan_key(self) -> None:
        with (
            patch.dict(os.environ, {"ETHERSCAN_API_KEY": "test-key"}, clear=True),
            self.assertRaisesRegex(SystemExit, "BLOCKSCOUT_API_KEY must be set"),
        ):
            verify_deployment.verification_settings("gnosis", GNOSIS_PROFILE)

    def test_loads_keyless_blockscout_settings(self) -> None:
        profile = dict(GNOSIS_PROFILE)
        profile.pop("verifier_api_key_env")

        settings = verify_deployment.verification_settings("gnosis", profile)

        self.assertEqual(settings["verifier"], "blockscout")
        self.assertNotIn("api_key_env", settings)

    def test_committed_gnosis_profiles_use_blockscout_pro_api(self) -> None:
        for name in ("gnosis-postage-v0.9.4", "gnosis-postage-v0.9.4-7d"):
            with self.subTest(profile=name):
                profile = load_profile(name)
                self.assertEqual(profile["verifier"], "blockscout")
                self.assertEqual(profile["verifier_url"], BLOCKSCOUT_PRO_URL)
                self.assertEqual(profile["verifier_api_key_env"], "BLOCKSCOUT_API_KEY")
                self.assertEqual(profile["explorer_url"], "https://gnosisscan.io/address/{address}")


class LoadDeploymentTests(unittest.TestCase):
    PROFILE = "sepolia-postage-v0.9.4"
    ADDRESS = "0x" + "ab" * 20

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.contracts = Path(tmp.name)
        patcher = patch.object(verify_deployment, "CONTRACTS", self.contracts)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write_record(self, args: list) -> None:
        record = {
            "address": self.ADDRESS,
            "args": args,
            "linkedData": {"chainId": 11155111, "profile": self.PROFILE, "version": "v2-rc4"},
        }
        directory = self.contracts / "deployments" / "sepolia"
        directory.mkdir(parents=True)
        (directory / "VolumeRegistry-v2-rc4.json").write_text(json.dumps(record))

    def profile_args(self) -> list:
        return [SEPOLIA_PROFILE["postage_stamp"], SEPOLIA_PROFILE["bzz"], 12, False]

    def test_loads_the_versioned_record(self) -> None:
        self.write_record(self.profile_args())
        path, deployment = verify_deployment.load_deployment(
            self.PROFILE, SEPOLIA_PROFILE, "sepolia", "v2-rc4"
        )

        self.assertEqual(path.name, "VolumeRegistry-v2-rc4.json")
        self.assertEqual(deployment["address"], self.ADDRESS)

    def test_rejects_permit_expiry_mismatch(self) -> None:
        self.write_record(self.profile_args()[:3] + [True])
        with self.assertRaisesRegex(SystemExit, "bzzPermitExpiry does not match"):
            verify_deployment.load_deployment(self.PROFILE, SEPOLIA_PROFILE, "sepolia", "v2-rc4")

    def test_rejects_a_three_argument_record(self) -> None:
        self.write_record(self.profile_args()[:3])
        with self.assertRaisesRegex(SystemExit, "missing constructor arguments"):
            verify_deployment.load_deployment(self.PROFILE, SEPOLIA_PROFILE, "sepolia", "v2-rc4")

    def test_requires_a_record_for_the_version(self) -> None:
        with self.assertRaisesRegex(SystemExit, "deployment record not found"):
            verify_deployment.load_deployment(self.PROFILE, SEPOLIA_PROFILE, "sepolia", "v2-rc9")


class VerificationCommandTests(unittest.TestCase):
    def test_encodes_profile_constructor_arguments(self) -> None:
        encoded = verify_deployment.encode_constructor(SEPOLIA_PROFILE)

        self.assertRegex(encoded, verify_deployment.ENCODED_CONSTRUCTOR)
        self.assertTrue(encoded.endswith("0" * 63 + "c" + "0" * 64))

    def test_builds_etherscan_command(self) -> None:
        settings = {"verifier": "etherscan"}
        command = verify_deployment.verification_command(
            SEPOLIA_PROFILE,
            settings,
            "0x33a53c79a08ed1f863905cd4c6ce036a4c493729",
            "https://rpc.example",
            "0x1234",
        )

        self.assertEqual(command[:2], ["forge", "verify-contract"])
        self.assertIn("11155111", command)
        self.assertIn("etherscan", command)
        self.assertNotIn("--verifier-url", command)
        self.assertEqual(command[-1], "--watch")

    def test_builds_blockscout_command_with_pro_api_url(self) -> None:
        settings = {
            "verifier": "blockscout",
            "verifier_url": BLOCKSCOUT_PRO_URL,
            "api_key_env": "BLOCKSCOUT_API_KEY",
        }
        with patch.dict(os.environ, {"BLOCKSCOUT_API_KEY": "secret-key"}):
            command = verify_deployment.verification_command(
                GNOSIS_PROFILE,
                settings,
                "0x33a53c79a08ed1f863905cd4c6ce036a4c493729",
                "https://rpc.gnosischain.com",
                "0x1234",
            )

        self.assertIn("blockscout", command)
        self.assertEqual(command[command.index("--verifier-url") + 1], BLOCKSCOUT_PRO_URL)
        self.assertFalse(any("secret-key" in part for part in command))


class VerificationEnvTests(unittest.TestCase):
    def test_passes_configured_key_to_forge(self) -> None:
        settings = {"verifier": "blockscout", "api_key_env": "BLOCKSCOUT_API_KEY"}
        with patch.dict(
            os.environ,
            {"BLOCKSCOUT_API_KEY": "blockscout-key", "ETHERSCAN_API_KEY": "etherscan-key"},
        ):
            env = verify_deployment.verification_env(settings)

        self.assertEqual(env["ETHERSCAN_API_KEY"], "blockscout-key")

    def test_passes_etherscan_key_through(self) -> None:
        settings = {"verifier": "etherscan", "api_key_env": "ETHERSCAN_API_KEY"}
        with patch.dict(os.environ, {"ETHERSCAN_API_KEY": "etherscan-key"}):
            env = verify_deployment.verification_env(settings)

        self.assertEqual(env["ETHERSCAN_API_KEY"], "etherscan-key")

    def test_withholds_ambient_key_when_none_configured(self) -> None:
        with patch.dict(os.environ, {"ETHERSCAN_API_KEY": "etherscan-key", "RPC_URL": "x"}):
            env = verify_deployment.verification_env({"verifier": "blockscout"})

        self.assertNotIn("ETHERSCAN_API_KEY", env)
        self.assertEqual(env["RPC_URL"], "x")


if __name__ == "__main__":
    unittest.main()
