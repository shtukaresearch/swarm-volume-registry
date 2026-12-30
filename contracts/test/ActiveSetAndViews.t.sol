// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import {RegistryFixture} from "./fixtures/RegistryFixture.sol";
import {VolumeRegistry} from "../src/VolumeRegistry.sol";
import {IVolumeRegistryViews} from "../src/interfaces/IVolumeRegistryViews.sol";

/// @notice Active set and views (DESIGN §7.4, swap-and-pop).
contract ActiveSetAndViewsTest is RegistryFixture {
    function test_activeSet_emptyInitially() public {
        assertEq(registry.getActiveVolumeCount(), 0);
        IVolumeRegistryViews.VolumeView[] memory vs = registry.getActiveVolumes(0, 10);
        assertEq(vs.length, 0);
    }

    function test_activeSet_insertionPreservesOrder() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 10);
        bytes32 v1 = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        bytes32 v2 = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        bytes32 v3 = _createDefaultVolume(OWNER, CHUNK_SIGNER);

        IVolumeRegistryViews.VolumeView[] memory vs = registry.getActiveVolumes(0, 3);
        assertEq(vs.length, 3);
        assertEq(vs[0].volumeId, v1);
        assertEq(vs[1].volumeId, v2);
        assertEq(vs[2].volumeId, v3);
    }

    function test_activeSet_swapPopMiddle() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 10);
        bytes32 v1 = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        bytes32 v2 = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        bytes32 v3 = _createDefaultVolume(OWNER, CHUNK_SIGNER);

        vm.prank(OWNER);
        registry.deleteVolume(v2);

        // Active list should be [v1, v3]. Swap-and-pop moved v3 into v2's slot.
        IVolumeRegistryViews.VolumeView[] memory vs = registry.getActiveVolumes(0, 10);
        assertEq(vs.length, 2);
        assertEq(vs[0].volumeId, v1);
        assertEq(vs[1].volumeId, v3);
        assertEq(registry.getActiveVolumeCount(), 2);
    }

    function test_activeSet_pagination() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 200);
        bytes32[] memory ids = new bytes32[](150);
        for (uint256 i = 0; i < 150; ++i) {
            ids[i] = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        }

        IVolumeRegistryViews.VolumeView[] memory page1 = registry.getActiveVolumes(0, 100);
        assertEq(page1.length, 100);
        for (uint256 i = 0; i < 100; ++i) {
            assertEq(page1[i].volumeId, ids[i]);
        }

        IVolumeRegistryViews.VolumeView[] memory page2 = registry.getActiveVolumes(100, 100);
        assertEq(page2.length, 50);
        for (uint256 i = 0; i < 50; ++i) {
            assertEq(page2[i].volumeId, ids[100 + i]);
        }

        // Offset beyond end returns empty.
        IVolumeRegistryViews.VolumeView[] memory overflow = registry.getActiveVolumes(150, 10);
        assertEq(overflow.length, 0);
    }

    function test_getVolume_resolvesPayerFromAccount() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);

        IVolumeRegistryViews.VolumeView memory v = registry.getVolume(id);
        assertEq(v.payer, PAYER);
        assertTrue(v.accountActive);
    }

    function test_getVolume_afterRevoke_showsInactive() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        vm.prank(OWNER);
        registry.revoke(OWNER);

        IVolumeRegistryViews.VolumeView memory v = registry.getVolume(id);
        assertEq(v.payer, PAYER, "payer identity retained after revoke");
        assertFalse(v.accountActive);
    }

    function test_volumeView_batchId_created() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        uint256 batchNonce = registry.nextNonce();
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        bytes32 batchId = keccak256(abi.encode(address(registry), bytes32(batchNonce)));

        assertEq(registry.getVolume(id).batchId, batchId);
        IVolumeRegistryViews.VolumeView[] memory vs = registry.getActiveVolumes(0, 1);
        assertEq(vs[0].volumeId, id);
        assertEq(vs[0].batchId, batchId);
    }

    function test_volumeView_batchId_registered() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 batchId = _createThinExternalBatch(CHUNK_SIGNER);
        bytes32 id = _registerDefault(OWNER, batchId);

        IVolumeRegistryViews.VolumeView memory v = registry.getVolume(id);
        assertEq(v.volumeId, id);
        assertEq(v.batchId, batchId);
        IVolumeRegistryViews.VolumeView[] memory vs = registry.getActiveVolumes(0, 1);
        assertEq(vs[0].volumeId, id);
        assertEq(vs[0].batchId, batchId);
    }

    function test_getAccount_returnsNonce() public {
        assertEq(registry.getAccount(OWNER).nonce, 0);
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 4);
        _createDefaultVolume(OWNER, CHUNK_SIGNER);
        _createDefaultVolume(OWNER, CHUNK_SIGNER);
        _registerDefault(OWNER, _createThinExternalBatch(CHUNK_SIGNER));

        IVolumeRegistryViews.Account memory a = registry.getAccount(OWNER);
        assertEq(a.payer, PAYER);
        assertTrue(a.active);
        assertEq(a.nonce, 3);
    }

    // ------------------------------------------------------------------
    // getRunway
    // ------------------------------------------------------------------

    function test_getRunway_afterCreate_isGraceBlocks() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        assertEq(registry.getRunway(id), GRACE_BLOCKS);
    }

    function test_getRunway_drainsOnePerBlock() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        _roll(5);
        assertEq(registry.getRunway(id), GRACE_BLOCKS - 5);
    }

    function test_getRunway_matchesRemainingOverPrice() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 batchId = _createThinExternalBatch(CHUNK_SIGNER);
        bytes32 id = _registerDefault(OWNER, batchId);
        _roll(1);
        assertEq(registry.getRunway(id), _remaining(batchId) / stamp.lastPrice());
    }

    function test_getRunway_priceRise_shortensIt() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        _roll(5);
        stamp.setPrice(INITIAL_PRICE * 2);
        // 10 blocks' worth left at the old price is 5 at double the price.
        assertEq(registry.getRunway(id), (GRACE_BLOCKS - 5) / 2);
    }

    function test_getRunway_afterTrigger_restored() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 4);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        _roll(5);
        registry.trigger(id);
        assertEq(registry.getRunway(id), GRACE_BLOCKS);
    }

    function test_getRunway_exhaustedBatch_isZero() public {
        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        _roll(GRACE_BLOCKS);
        // Still Active until a trigger notices, but nothing is left.
        assertEq(uint8(registry.getVolume(id).status), uint8(IVolumeRegistryViews.Status.Active));
        assertEq(registry.getRunway(id), 0);
    }

    function test_getRunway_unknownOrRetired_isZero() public {
        assertEq(registry.getRunway(keccak256("unknown")), 0);

        _activateAccount(OWNER, PAYER, _expectedCreateCharge(DEFAULT_DEPTH) * 2);
        bytes32 id = _createDefaultVolume(OWNER, CHUNK_SIGNER);
        vm.prank(OWNER);
        registry.deleteVolume(id);
        // The batch keeps its balance; the retired volume reports none.
        assertGt(_remaining(_batchOf(id)), 0);
        assertEq(registry.getRunway(id), 0);
    }
}
