// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "./FisheriesManagement.sol";
import "./InspectorAuthorization.sol";
import "./FishMarketplace.sol";

contract Govt{
    address public owner;
    FisheriesManagement public fisheries;
    InspectorAuthorization public inspectorAuth;
    FishMarketplace public marketplace;

    mapping(uint256 => bool) public stolenBatches;
    mapping(uint256 => bool) public InsurancePaid;
    // Track pending buybacks requested by the owner (listingId -> wei amount)
    mapping(uint256 => uint256) public pendingBuybackAmount;

    event ReportedStolen(uint256 indexed batchId, address reporter);
    event InsurancePaidForDisputeBatch(uint256 indexed batchId, address fisher, uint256 amount);
    event InsurancePaidForStolenBatch(uint256 indexed batchId, address fisher, uint256 amount);
    // event InspectorAuthorized(address inspectorAdd);
    // event InspectorRevoked(address inspectorAdd);
    event BuyBack(uint256 listingId, uint256 weight, uint256 totalPrice);
    event BuyBackExecuted(uint256 listingId, uint256 weight, uint256 totalPrice, address executedBy);
    event Deposit(address indexed from, uint256 amount);
    event Withdraw(address indexed to, uint256 amount);
    // Events used when Govt cannot directly call InspectorAuthorization (e.g. InspectorAuthorization.government != Govt)
    event InspectorAuthorizationRequested(address inspector);
    event InspectorRevocationRequested(address inspector);

    modifier onlyOwner(){
        require(msg.sender == owner, "Only Govt can do this");
        _;
    }

    constructor(address fisheriesAddress, address inspectorAuthAddress, address marketplaceAddress){
        owner = msg.sender;
        fisheries = FisheriesManagement(fisheriesAddress);
        inspectorAuth = InspectorAuthorization(inspectorAuthAddress);
        marketplace = FishMarketplace(marketplaceAddress);
    }

    function setFisheriesManagement(address addr) external onlyOwner {
        fisheries = FisheriesManagement(addr);
    }

    function setInspectorAuthorization(address addr) external onlyOwner {
        inspectorAuth = InspectorAuthorization(addr);
    }

    function setMarketplace(address addr) external onlyOwner {
        marketplace = FishMarketplace(addr);
    }

    function reportStolen(uint256 batchId) external {
        stolenBatches[batchId] = true;
        emit ReportedStolen(batchId, msg.sender);
    }

    function payInsuranceForDisputeBatch(uint256 _batchId, uint256 _amount) external onlyOwner {
        ( uint256 id,
        address fisher,
        ,
        ,
        ,
        bool inDispute,
        bool sustainable,
        ) = fisheries.getFishBatch(_batchId);
        require(id == _batchId, "Batch doesn't exist");
        require(inDispute == true, "Batch not in dispute");
        // require(sustainable == false, "Batch is not sustainable");
        require(InsurancePaid[_batchId] == false, "Insurance already paid (insurance can only be given once for a batch)");
        
        // Mark as paid first to prevent reentrancy
        InsurancePaid[_batchId] = true;
        
        // Emit event to record the insurance payment
        emit InsurancePaidForDisputeBatch(_batchId, fisher, _amount);
    }

    function payInsuranceForStolen(uint256 _batchId, uint256 _amount) external payable onlyOwner {
        require(stolenBatches[_batchId] == true, "Batch not Stolen");
        ( uint256 id,
        address fisher,
        ,
        ,
        ,
        ,
        ,
        ) = fisheries.getFishBatch(_batchId);
        require(id == _batchId, "Batch doesn't exist");
        require(InsurancePaid[_batchId] == false, "Insurance already paid (insurance can only be given once for a batch)");
        require(msg.value >= _amount, "Insufficient ETH sent with transaction");

        payable(fisher).transfer(_amount);
        InsurancePaid[_batchId] = true;
        stolenBatches[_batchId] = false;
        emit InsurancePaidForStolenBatch(_batchId, fisher, _amount);      
    }

    function authorizeInspector(address _inspectorAdd) external onlyOwner{
        // Try to call the InspectorAuthorization contract directly. If it reverts (for example because
        // InspectorAuthorization.government != address(this)), emit an event so an off-chain signer
        // (the owner EOA) can fulfill the request by calling InspectorAuthorization.authorizeInspector(...).
        try inspectorAuth.authorizeInspector(_inspectorAdd) {
            // success: InspectorAuthorization contract will emit its own event
        } catch {
            emit InspectorAuthorizationRequested(_inspectorAdd);
        }
    }

    function revokeInspector(address _inspectorAdd) external onlyOwner{
        try inspectorAuth.revokeInspector(_inspectorAdd) {
            // success
        } catch {
            emit InspectorRevocationRequested(_inspectorAdd);
        }
    }

    // New two-step buyback: owner records the buyback request (no funds required),
    // then the government wallet executes the actual purchase by calling the
    // marketplace contract (so the ETH flows from the government wallet to the marketplace/fisher).
    function buyBackUnsoldBatch(uint256 _listingId, uint256 _weight) external onlyOwner{
        ( uint256 listingId,
        ,
        ,
        , 
        ,
        uint256 pricePerKg,
        ) = marketplace.getListingDetails(_listingId);
        require(listingId == _listingId, "Batch doesn't exist in the marketplace");
        uint256 totalPrice = _weight * pricePerKg;

        // Record pending buyback amount so off-chain code can detect/verify it
        pendingBuybackAmount[_listingId] = totalPrice;

        // Emit BuyBack as a record that the government intends to execute the buyback
        emit BuyBack(_listingId, _weight, totalPrice);
    }

    // Owner (or backend) can execute a recorded buyback. The caller may provide the necessary
    // ETH as msg.value or the contract can use previously deposited funds. This function will
    // call the marketplace.buyFish(...) with the required value so the marketplace updates
    // listing state and transfers payment to the fisherman.
    function executeBuyBack(uint256 _listingId, uint256 _weight) external payable onlyOwner {
        ( uint256 listingId,
        ,
        ,
        , 
        ,
        uint256 pricePerKg,
        ) = marketplace.getListingDetails(_listingId);
        require(listingId == _listingId, "Batch doesn't exist in the marketplace");
        uint256 totalPrice = _weight * pricePerKg;

        // Ensure a buyback was requested for this listing and amount matches
        require(pendingBuybackAmount[_listingId] == totalPrice, "No matching pending buyback recorded");

        // Allow caller to provide funds directly or use contract balance
        require(address(this).balance + msg.value >= totalPrice, "Govt: insufficient funds to execute buyback");

        // If caller provided ETH in this call, it will be part of the contract balance during the internal call
        // Execute the marketplace purchase; this forwards funds from this contract to the marketplace
        marketplace.buyFish{value: totalPrice}(_listingId, _weight);

        // Clear pending buyback entry
        pendingBuybackAmount[_listingId] = 0;

        emit BuyBackExecuted(_listingId, _weight, totalPrice, msg.sender);
    }

    receive() external payable{
        emit Deposit(msg.sender, msg.value);
    }

    function deposit() external payable {
        emit Deposit(msg.sender, msg.value);
    }

    function withdraw(uint256 amount, address payable to) external onlyOwner{
        require(address(this).balance >= amount, "Government: insufficient funds");
        to.transfer(amount);
        emit Withdraw(to, amount);
    }
}