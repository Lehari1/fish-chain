const express = require("express");
const router = express.Router();
const contracts = require("../config/contracts");
const { ethers } = require("ethers");

// In-memory storage for pending inspector requests
// In a real application, this would be stored in a database
let pendingRequests = [];
let requestIdCounter = 1;
// In-memory list of approved/authorized inspectors (simple cache)
// Each entry: { id, address, timestamp, approvedAt }
let approvedInspectors = [];
// In-memory tracking for marketplace listings -> used to detect unsold listings
// listingId (number) -> { listingId, batchId, createdAt, lastCheckedAt }
let pendingListings = new Map();
// unsoldListings: listingId -> { listingId, batchId, fisher, availableWeight, pricePerKg, createdAt }
let unsoldListings = new Map();

// Rebuild approvedInspectors from on-chain events at startup and subscribe to future events
async function rebuildApprovedInspectors() {
  try {
    console.log('Rebuilding approvedInspectors cache from on-chain events...');
    approvedInspectors = []; // reset

    // Try to read past events via contract - ethers v6 doesn't have getPastEvents; rely on scanning listings/holders if available
    // Fallback: query authorizedInspectors mapping for a small set of known accounts is impractical; instead try to subscribe to future events and
    // attempt a best-effort reconstruction by scanning the chain for InspectorAuthorized/InspectorRevoked logs using provider

    const inspectorContract = contracts.inspectorAuthorization; // wrapper
    const rawContract = inspectorContract && inspectorContract._contract ? inspectorContract._contract : null;
    // Our createContractWrapper doesn't expose the raw ethers.Contract, so attempt to recreate one for event scanning
    let provider = null;
    try {
      provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    } catch (e) {
      console.warn('Could not create provider for event scanning:', e.message || e);
    }

    // If we can get an ABI and address, create a temporary contract to query events
    try {
      const inspectorAddr = process.env.INSPECTOR_AUTHORIZATION_CONTRACT_ADDRESS;
      const inspectorABI = require('../artifacts/contracts/InspectorAuthorization.sol/InspectorAuthorization.json').abi;
      if (provider && inspectorAddr && inspectorABI) {
        const ethersContract = new ethers.Contract(inspectorAddr, inspectorABI, provider);

        // Query all InspectorAuthorized events from block 0 to latest (works for local/dev chains)
        const fromBlock = 0;
        const toBlock = 'latest';
        const filterAuth = ethersContract.filters.InspectorAuthorized();
        const logsAuth = await provider.getLogs({ ...filterAuth, fromBlock, toBlock, address: inspectorAddr });
        const iface = new ethers.Interface(inspectorABI);
        for (const log of logsAuth) {
          try {
            const parsed = iface.parseLog(log);
            const inspectorAddrLog = parsed.args.inspector || parsed.args[0];
            if (inspectorAddrLog) {
              const addr = inspectorAddrLog.toString();
              if (!approvedInspectors.find(i => i.address.toLowerCase() === addr.toLowerCase())) {
                approvedInspectors.push({ id: null, address: addr, timestamp: Math.floor(Date.now()/1000), approvedAt: Math.floor(Date.now()/1000) });
              }
            }
          } catch (e) { /* ignore parse errors */ }
        }

        // Remove those which are revoked
        const filterRev = ethersContract.filters.InspectorRevoked();
        const logsRev = await provider.getLogs({ ...filterRev, fromBlock, toBlock, address: inspectorAddr });
        for (const log of logsRev) {
          try {
            const parsed = iface.parseLog(log);
            const addr = (parsed.args.inspector || parsed.args[0]).toString();
            approvedInspectors = approvedInspectors.filter(i => i.address.toLowerCase() !== addr.toLowerCase());
          } catch (e) { /* ignore */ }
        }

        console.log(`Rebuilt approvedInspectors cache: ${approvedInspectors.length} entries`);

        // Subscribe to future events to keep cache updated
        ethersContract.on('InspectorAuthorized', (inspector) => {
          try {
            const addr = inspector.toString();
            if (!approvedInspectors.find(i => i.address.toLowerCase() === addr.toLowerCase())) {
              approvedInspectors.push({ id: null, address: addr, timestamp: Math.floor(Date.now()/1000), approvedAt: Math.floor(Date.now()/1000) });
              console.log(`InspectorAuthorized event: ${addr} -> added to cache`);
            }
          } catch (e) { console.warn('Error handling InspectorAuthorized event', e); }
        });

        ethersContract.on('InspectorRevoked', (inspector) => {
          try {
            const addr = inspector.toString();
            approvedInspectors = approvedInspectors.filter(i => i.address.toLowerCase() !== addr.toLowerCase());
            console.log(`InspectorRevoked event: ${addr} -> removed from cache`);
          } catch (e) { console.warn('Error handling InspectorRevoked event', e); }
        });
      } else {
        console.warn('Skipping event scan: missing provider/inspector contract details');
      }
    } catch (e) {
      console.warn('Error during inspector event scan/subscription:', e && e.message ? e.message : e);
    }
  } catch (e) {
    console.error('Failed to rebuild approvedInspectors:', e && e.message ? e.message : e);
  }
}

// Test route to verify server is working
router.get("/test", (req, res) => {
  res.json({ 
    message: "Backend server is running!", 
    timestamp: new Date().toISOString(),
    routes: [
      "GET /api/test",
      "POST /api/inspector/request-authorization (requires: address only)",
      "GET /api/inspector/check/:address",
      "GET /api/inspector/government"
    ],
    note: "Inspector registration now only requires wallet address"
  });
});

const validateAddress = (req, res, next) => {
  const address = req.body.address || req.params.address;
  if (address && !ethers.isAddress(address)) {
    return res.status(400).json({ message: "Invalid Ethereum address" });
  }
  next();
};

// Helper to safely extract tx hash from wrapper result which may be { tx, receipt } or a raw tx
const getTxHash = (result) => {
  return (result && result.tx && result.tx.hash) ? result.tx.hash : (result && result.hash) ? result.hash : null;
};

async function checkSyncStatus() {
  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    const syncStatus = await provider.send('eth_syncing');
    console.log('eth_syncing:', syncStatus);
  } catch (e) {
    console.warn('checkSyncStatus: provider unavailable or RPC_URL not reachable:', e && e.message ? e.message : e);
  }
}

checkSyncStatus();

async function trackBlockNumber() {
  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    let currentBlock = await provider.getBlockNumber();
    console.log(`Current Block Number: ${currentBlock}`);

    // Continuously track, but with a delay
    setInterval(async () => {
      try {
        const newBlock = await provider.getBlockNumber();
        if (newBlock !== currentBlock) {
          currentBlock = newBlock;
          console.log(`New Block: ${currentBlock}`);
        }
      } catch (e) {
        console.warn('trackBlockNumber: failed to poll block number:', e && e.message ? e.message : e);
      }
    }, 10000); // Poll every 10 seconds
  } catch (e) {
    console.warn('trackBlockNumber: provider unavailable, will not poll blocks:', e && e.message ? e.message : e);
  }
}

trackBlockNumber();


// logs new batches
router.post("/fisheries/logcatch", async (req, res) => {
  console.log("Received request for /fisheries/logcatch");
  let { weight, pricePerKg, fishermanWallet } = req.body;
  weight = Number(weight);
  pricePerKg = Number(pricePerKg);

  if (isNaN(weight) || weight <= 0) {
    return res.status(400).json({ message: "Invalid weight. Must be a positive integer." });
  }

  if (isNaN(pricePerKg) || pricePerKg <= 0) {
    return res.status(400).json({ message: "Invalid pricePerKg. Must be a positive integer." });
  }

  if (!fishermanWallet || typeof fishermanWallet !== 'string' || fishermanWallet.trim() === '') {
    return res.status(400).json({ message: "Fisherman wallet address is required." });
  }

  // Validate Ethereum address format
  if (!/^0x[a-fA-F0-9]{40}$/.test(fishermanWallet.trim())) {
    return res.status(400).json({ message: "Invalid fisherman wallet address format." });
  }

  try {
    const result = await contracts.fisheriesManagement.logCatch(weight, pricePerKg, fishermanWallet.trim());
    
    res.json({
      message: "Fish catch logged successfully",
      txHash: getTxHash(result)
    });

  } catch (error) {
    console.error("Error logging catch:", error);
    res.status(500).json({ 
      message: error.message || "Error logging catch" 
    });
  }
});

// update sustainability status of batch (done by inspector)
router.post("/fisheries/updatesustainability", async (req, res) => {
  const { batchId, sustainable } = req.body;

  try {
    const result = await contracts.fisheriesManagement.updateSustainability(
      batchId,
      sustainable
    );

    res.json({
      message: "Sustainability updated successfully",
      batchId,
      sustainable,
      txHash: getTxHash(result)
    });
  } catch (error) {
    console.error("Error updating sustainability:", error);
    res.status(500).json({ 
      message: error.message || "Error updating sustainability" 
    });
  }
});

// (raiseDispute route implemented later with marketplace cleanup and dispute tracking)

// get batch info
router.get("/fisheries/batch/:batchId", async (req, res) => {
  try {
    const batchId = Number(req.params.batchId);
    const batch = await contracts.fisheriesManagement.getFishBatch(batchId);

    const weightStr = batch[2].toString();
    const weightNum = Number(weightStr);
    const parsedBatch = {
      id: batch[0].toString(), 
      fisher: batch[1],
      weight: weightStr, 
      pricePerKg: batch[3].toString(), 
      // Consider a batch sold if its remaining weight is zero
      isSold: (weightNum === 0) || batch[4],
      inDispute: batch[5],
      sustainable: batch[6],
      transferIds: batch[7].map((id) => id.toString()) 
    };

    res.json(parsedBatch);
  } catch (error) {
    console.error("Error fetching batch:", error);
    res.status(500).json({ message: `Error fetching batch: ${error.message}` });
  }
});

// list all fish batches (for inspector dashboard)
router.get('/fisheries/batches', async (req, res) => {
  try {
    // optional query params for pagination
    const limit = req.query.limit ? Number(req.query.limit) : null;
    const offset = req.query.offset ? Number(req.query.offset) : 0;

    const nextIdRaw = await contracts.fisheriesManagement.nextBatchId();
    const nextId = Number(nextIdRaw);
    const results = [];

    // Query FishBought events to get buyer addresses for sold batches
    const buyerMap = new Map(); // Maps batchId -> buyer address
    try {
      // Get all listings first to map listingId to batchId
      const nextListingId = await contracts.fishMarketplace.nextListingId();
      const listingToBatchMap = new Map();
      
      for (let i = 1; i < Number(nextListingId); i++) {
        try {
          const listing = await contracts.fishMarketplace.getListingDetails(i);
          const batchId = Number(listing[1].toString());
          listingToBatchMap.set(i, batchId);
        } catch (err) {
          // Skip invalid listings
        }
      }

      // Query FishBought events
      const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
      const marketplaceAddress = process.env.FISH_MARKETPLACE_CONTRACT_ADDRESS;
      const marketplaceABI = require("../artifacts/contracts/FishMarketplace.sol/FishMarketplace.json").abi;
      const marketplaceContract = new ethers.Contract(marketplaceAddress, marketplaceABI, provider);

      // Get events from block 0 to latest
      const filter = marketplaceContract.filters.FishBought();
      const events = await marketplaceContract.queryFilter(filter, 0);
      
      // Map buyer addresses to batchIds
      for (const event of events) {
        const listingId = Number(event.args.listingId.toString());
        const buyer = event.args.buyer;
        const batchId = listingToBatchMap.get(listingId);
        if (batchId) {
          // If multiple purchases, use the first buyer (or you could track all buyers)
          if (!buyerMap.has(batchId)) {
            buyerMap.set(batchId, buyer);
          }
        }
      }
    } catch (err) {
      console.warn('Error querying FishBought events:', err.message || err);
      // Continue without buyer addresses if event query fails
    }


    // iterate from 1 to nextId-1
    for (let i = 1; i < nextId; i++) {
      if (limit !== null && results.length >= limit) break;
      if (i < offset) continue;

      try {
        const b = await contracts.fisheriesManagement.getFishBatch(i);
        const weightStr = b[2].toString();
        const weightNum = Number(weightStr);
        const batchData = {
          id: Number(b[0].toString()),
          fisher: b[1],
          weight: weightStr,
          pricePerKg: b[3].toString(),
          // Consider a batch sold if its remaining weight is zero
          isSold: (weightNum === 0) || b[4],
          inDispute: b[5],
          sustainable: b[6],
          transferIds: Array.isArray(b[7]) ? b[7].map(x => x.toString()) : []
        };
        
        // Add buyer address if batch is sold
        if (buyerMap.has(i)) {
          batchData.buyerId = buyerMap.get(i);
        }
        
        results.push(batchData);
      } catch (err) {
        // skip missing batches
        console.warn('Skipping batch', i, err.message || err);
      }
    }

    res.json(results);
  } catch (error) {
    console.error('Error fetching batches:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch batches' });
  }
});

// update weight of batch
// ***************************************************************
router.put("/fisheries/updateweight/:batchId", async (req, res) => {
  const { weight } = req.body;
  const batchId = Number(req.params.batchId);

  if (isNaN(weight) || weight <= 0) {
    return res.status(400).json({ message: "Invalid weight" });
  }

  try {
    const result = await contracts.fisheriesManagement.updateweight(batchId, weight);
    
    res.json({
      message: "Weight updated successfully",
      batchId: batchId,
      newWeight: weight,
      txHash: getTxHash(result)
    });
  } catch (error) {
    console.error("Error updating weight:", error);
    res.status(500).json({ 
      message: error.message || "Error updating weight" 
    });
  }
});


// list fish on marketplace for sale
router.post("/marketplace/list", async (req, res) => {
  const { batchId, weight, pricePerKg } = req.body;

  if (isNaN(batchId) || batchId < 0) {
    return res.status(400).json({ message: "Invalid batch ID" });
  }

  if (isNaN(weight) || weight < 0) {
    return res.status(400).json({ message: "Invalid weight" });
  }

  if (isNaN(pricePerKg) || pricePerKg < 0) {
    return res.status(400).json({ message: "Invalid price per kg" });
  }

  try {
    const result = await contracts.fishMarketplace.listFish(
      batchId,
      weight,
      pricePerKg
    );

    // Try to extract listingId from the transaction receipt events (if the contract emits it)
    const receipt = result && (result.receipt || null);
    // Detailed logging: dump receipt and each event's name + args for debugging
    try {
      if (receipt) {
        console.log('Listing transaction receipt:', JSON.stringify(receipt, (k, v) => {
          // Replace big objects like provider with simple markers to avoid huge output
          if (k === 'transaction' || k === 'logs' || k === 'raw') return '[REDACTED]';
          return v;
        }, 2));
      } else {
        console.log('No transaction receipt available for listFish result. Raw result:', JSON.stringify(result, (k, v) => { try { return (v && typeof v === 'object' && v._isBigNumber) ? v.toString() : v; } catch(e){ return String(v); } }, 2));
      }

      if (receipt && Array.isArray(receipt.events) && receipt.events.length > 0) {
        console.log(`Receipt contains ${receipt.events.length} event(s):`);
        receipt.events.forEach((ev, idx) => {
          try {
            const evName = ev.event || ev.eventName || ev.name || `event_${idx}`;
            const args = ev.args;
            let argsRepr = null;
            try {
              if (Array.isArray(args)) {
                argsRepr = args.map(a => (a && typeof a.toString === 'function') ? a.toString() : JSON.stringify(a)).join(', ');
              } else if (args && typeof args === 'object') {
                const obj = {};
                Object.keys(args).forEach(k => {
                  try { obj[k] = (args[k] && typeof args[k].toString === 'function') ? args[k].toString() : args[k]; } catch(e) { obj[k] = String(args[k]); }
                });
                argsRepr = JSON.stringify(obj);
              } else {
                argsRepr = String(args);
              }
            } catch (e) {
              argsRepr = '<<unserializable>>';
            }
            console.log(`  Event[${idx}] ${evName} -> args: ${argsRepr}`);
          } catch (e) {
            console.warn('Error logging event entry', e && e.message ? e.message : e);
          }
        });
      } else {
        console.log('Receipt contains no events');
      }
    } catch (e) {
      console.warn('Error while logging receipt/events:', e && e.message ? e.message : e);
    }
    let listingId = null;
    if (receipt && receipt.events && Array.isArray(receipt.events)) {
      for (const ev of receipt.events) {
        if (ev && ev.args) {
          // Common pattern: first arg or named 'listingId'
          if (ev.args.listingId) {
            listingId = ev.args.listingId.toString();
            break;
          }
          // fallback to first positional arg
          if (ev.args[0]) {
            try { listingId = ev.args[0].toString(); break; } catch (e) { /* ignore */ }
          }
        }
      }
    }

    const txHash = getTxHash(result);

    // If we couldn't extract listingId from the receipt, try to inspect the latest listing
    if (!listingId) {
      try {
        const nextListing = await contracts.fishMarketplace.nextListingId();
        const lastIndex = Number(nextListing) - 1;
        if (lastIndex > 0) {
          const lastListing = await contracts.fishMarketplace.getListingDetails(lastIndex);
          const lastBatchId = Number(lastListing[1].toString());
          if (lastBatchId === Number(batchId)) {
            listingId = lastIndex.toString();
          }
        }
      } catch (e) {
        console.warn('Could not determine listingId from contract state', e && e.message ? e.message : e);
      }
    }

    // If we have a numeric listingId, fetch and return the parsed listing for frontend convenience
    let parsedListing = null;
    try {
      const numericId = listingId && !isNaN(Number(listingId)) ? Number(listingId) : null;
      if (numericId) {
        const listingDetails = await contracts.fishMarketplace.getListingDetails(numericId);
        parsedListing = {
          listingId: listingDetails[0].toString(),
          batchId: listingDetails[1].toString(),
          fisher: listingDetails[2],
          totalWeight: listingDetails[3].toString(),
          availableWeight: listingDetails[4].toString(),
          pricePerKg: listingDetails[5].toString(),
          isSoldOut: listingDetails[6]
        };
      }
    } catch (e) {
      console.warn('Could not fetch parsed listing after create:', e && e.message ? e.message : e);
    }

    // Register pending listing so we can detect unsold listings after a timeout (e.g. 2 minutes for testing)
    try {
      const numericId = listingId && !isNaN(Number(listingId)) ? Number(listingId) : null;
      if (numericId) {
        const createdAt = Date.now();
        pendingListings.set(numericId, { listingId: numericId, batchId: Number(batchId), createdAt, lastCheckedAt: createdAt });

        // Schedule a check after 2 minutes (120000 ms) to mark as unsold if not sold
        setTimeout(async () => {
          try {
            // If already moved to unsold or removed, skip
            if (!pendingListings.has(numericId)) return;
            const details = await contracts.fishMarketplace.getListingDetails(numericId);
            const availableWeight = Number(details[4].toString());
            const isSoldOut = details[6];
            if (!isSoldOut && availableWeight > 0) {
              // mark unsold
              unsoldListings.set(numericId, {
                listingId: numericId,
                batchId: Number(details[1].toString()),
                fisher: details[2],
                availableWeight: availableWeight,
                pricePerKg: details[5].toString(),
                createdAt
              });
              console.log(`⏳ Listing ${numericId} marked unsold after timeout`);
            }
            // Remove from pendingListings regardless
            pendingListings.delete(numericId);
          } catch (e) {
            console.warn('Error checking listing for unsold timeout:', e && e.message ? e.message : e);
          }
        }, 120000); // 2 minutes for testing
      }
    } catch (e) {
      console.warn('Failed to register pending listing for unsold tracking:', e && e.message ? e.message : e);
    }

    console.debug('Listing result', { batchId, listingId, txHash, parsedListing });

    res.json({
      message: "Fish listed successfully",
      listingId: listingId || txHash,
      txHash,
      parsedListing
    });
  } catch (error) {
    console.error("Error listing fish:", error);
    res.status(500).json({ 
      message: error.message || "Error listing fish" 
    });
  }
});

// get that listing details
router.get("/marketplace/listing/:listingId", async (req, res) => {
  try {
    const listingId = Number(req.params.listingId); // Extract listingId from the request params
    const listing = await contracts.fishMarketplace.getListingDetails(listingId); // Call the contract function

    // Parse the returned listing data
    const parsedListing = {
      listingId: listing[0].toString(),
      batchId: listing[1].toString(),
      fisher: listing[2],
      totalWeight: listing[3].toString(),
      availableWeight: listing[4].toString(),
      pricePerKg: listing[5].toString(),
      isSoldOut: listing[6],
    };

    // Respond with the parsed listing details as JSON
    res.json(parsedListing);
  } catch (error) {
    console.error("Error fetching listing details:", error); // Log the error
    res.status(500).json({ message: `Error fetching listing details: ${error.message}` }); // Return an error response
  }
});

// list all marketplace listings
router.get('/marketplace/listings', async (req, res) => {
  try {
    const nextId = await contracts.fishMarketplace.nextListingId();
    const n = Number(nextId);
    const parsed = [];
    // Fetch listings one-by-one but in parallel batches to also check batch dispute status
    const listingCalls = [];
    for (let i = 1; i < n; i++) listingCalls.push(contracts.fishMarketplace.getListingDetails(i));
    const results = await Promise.allSettled(listingCalls);

    // For each listing, skip if its underlying batch is marked inDispute on-chain
    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const listing = r.value;
      try {
        const listingId = listing[0].toString();
        const batchId = Number(listing[1].toString());

        // Query batch to check if it's in dispute; if in dispute, hide it from marketplace listings
        let batchInfo = null;
        try {
          batchInfo = await contracts.fisheriesManagement.getFishBatch(batchId);
        } catch (e) {
          // if batch read fails, include listing to avoid accidentally hiding valid listings
          batchInfo = null;
        }

        const inDispute = batchInfo ? Boolean(batchInfo[5]) : false;
        if (inDispute) {
          // Skip this listing so it won't be shown in marketplace
          continue;
        }

        parsed.push({
          listingId,
          batchId: batchId.toString(),
          fisher: listing[2],
          totalWeight: listing[3].toString(),
          availableWeight: listing[4].toString(),
          pricePerKg: listing[5].toString(),
          isSoldOut: listing[6]
        });
      } catch (e) {
        // ignore problematic listing
        continue;
      }
    }

    res.json(parsed);
  } catch (error) {
    console.error('Error fetching listings:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch listings' });
  }
});

// Return unsold listings that were marked after timeout
router.get('/marketplace/unsold', async (req, res) => {
  try {
    const arr = [];
    for (const [id, info] of unsoldListings.entries()) {
      arr.push({
        listingId: info.listingId,
        batchId: info.batchId,
        fisher: info.fisher,
        availableWeight: info.availableWeight,
        pricePerKg: info.pricePerKg,
        createdAt: info.createdAt
      });
    }
    res.json({ listings: arr, count: arr.length });
  } catch (error) {
    console.error('Error fetching unsold listings:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch unsold listings' });
  }
});

// Adjust listing price by batchId (helper endpoint)
router.post('/marketplace/adjustByBatch', async (req, res) => {
  // Accept either `newPricePerKg` or `newPrice` (frontend may send `newPrice`)
  const { batchId } = req.body;
  const rawNewPrice = req.body.newPricePerKg ?? req.body.newPrice ?? req.body.new_price;

  if (!batchId) return res.status(400).json({ message: 'batchId required' });
  if (rawNewPrice === undefined || rawNewPrice === null || rawNewPrice === '') return res.status(400).json({ message: 'newPricePerKg (or newPrice) required' });

  const newPriceNum = Number(rawNewPrice);
  if (isNaN(newPriceNum)) return res.status(400).json({ message: 'Invalid new price' });

  try {
    const nextId = await contracts.fishMarketplace.nextListingId();
    const n = Number(nextId);
    let found = false;
    let resultTx = null;
    for (let i = 1; i < n; i++) {
      const listing = await contracts.fishMarketplace.getListingDetails(i);
      const listingBatchId = Number(listing[1].toString());
      if (listingBatchId === Number(batchId)) {
        // Adjust this listing
        resultTx = await contracts.fishMarketplace.adjustListingPrice(i, newPriceNum);
        found = true;
        break;
      }
    }

    if (!found) return res.status(404).json({ message: 'Listing for batchId not found' });

    const txHash = getTxHash(resultTx);
    res.json({ message: 'Price adjusted', txHash });
  } catch (error) {
    console.error('Error adjusting listing by batch:', error);
    res.status(500).json({ message: error.message || 'Failed to adjust listing by batch' });
  }
});

// direct listing price adjustment (marketplace)
router.post('/marketplace/adjustListingPrice', async (req, res) => {
  const { listingId, newPricePerKg } = req.body;
  if (!listingId || isNaN(Number(listingId))) return res.status(400).json({ message: 'Invalid listingId' });
  if (!newPricePerKg || isNaN(Number(newPricePerKg))) return res.status(400).json({ message: 'Invalid newPricePerKg' });
  try {
  const result = await contracts.fishMarketplace.adjustListingPrice(Number(listingId), Number(newPricePerKg));
  const txHash = getTxHash(result);
  res.json({ message: 'Listing price adjusted', txHash });
  } catch (error) {
    console.error('Error adjusting listing price:', error);
    res.status(500).json({ message: error.message || 'Failed to adjust listing price' });
  }
});

// buy
router.post("/marketplace/buy/:listingId", async (req, res) => {
  const { weight, buyerPrivateKey } = req.body;
  try {
    const listingIdNum = Number(req.params.listingId);
    const weightNum = Number(weight);
    if (!listingIdNum || isNaN(listingIdNum)) return res.status(400).json({ message: 'Invalid listingId' });
    if (!weightNum || isNaN(weightNum) || weightNum <= 0) return res.status(400).json({ message: 'Invalid weight' });
    if (!buyerPrivateKey || buyerPrivateKey.trim() === '') return res.status(400).json({ message: 'Buyer private key is required' });

    // Create a wallet from the buyer's private key
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    let buyerWallet;
    try {
      buyerWallet = new ethers.Wallet(buyerPrivateKey.trim(), provider);
    } catch (error) {
      return res.status(400).json({ message: 'Invalid buyer private key format' });
    }

    // Compute price from on-chain listing pricePerKg
    const listing = await contracts.fishMarketplace.getListingDetails(listingIdNum);
    const pricePerKg = Number(listing[5]);
    const totalWei = pricePerKg * weightNum;
    const totalEth = (totalWei / 1e18).toString();

    console.log(`Buyer ${buyerWallet.address} attempting to buy ${weightNum} kg for ${totalEth} ETH`);

    // Create a contract instance connected to the buyer's wallet
    const fishMarketplaceABI = require("../artifacts/contracts/FishMarketplace.sol/FishMarketplace.json").abi;
    const marketplaceAddress = process.env.FISH_MARKETPLACE_CONTRACT_ADDRESS;
    const buyerMarketplaceContract = new ethers.Contract(marketplaceAddress, fishMarketplaceABI, buyerWallet);

    // Call buyFish using the buyer's wallet
    const tx = await buyerMarketplaceContract.buyFish(listingIdNum, weightNum, { value: totalWei });
    const receipt = await tx.wait();
    
    // Log transaction details
    console.log(`Contract call:       fishMarketplace#buyFish`);
    console.log(`  Transaction:         ${tx.hash}`);
    console.log(`  From:                ${tx.from}`);
    console.log(`  To:                  ${tx.to}`);
    console.log(`  Value:               ${ethers.formatEther(tx.value || '0')} ETH`);
    console.log(`  Gas used:            ${receipt.gasUsed} of ${tx.gasLimit}`);
    console.log(`  Block #${receipt.blockNumber}:           ${receipt.blockHash}`);
    console.log('\n');
    
    const txHash = tx.hash;
    
    // Check if listing is now sold out
    const updatedListing = await contracts.fishMarketplace.getListingDetails(listingIdNum);
    const isSoldOut = updatedListing[6]; // isSoldOut field
    // If this listing was tracked as unsold/pending, remove it from those maps when sold
    try {
      // remove from unsoldListings if present
      if (unsoldListings.has(listingIdNum)) {
        unsoldListings.delete(listingIdNum);
      }
      if (pendingListings.has(listingIdNum)) {
        pendingListings.delete(listingIdNum);
      }
    } catch (e) {
      console.warn('Error cleaning up listing maps after purchase:', e && e.message ? e.message : e);
    }
    
    res.json({ 
      message: "Fish purchased successfully", 
      txHash,
      buyerId: buyerWallet.address,
      weight: weightNum,
      totalCost: totalEth,
      isSoldOut: isSoldOut
    });
  } catch (error) {
    console.error("Error buying fish:", error);
    res.status(500).json({ message: `Error buying fish: ${error.message}` });
  }
});

// we record the transfer of fish batches through various stages here
router.post("/transfer/record", async (req, res) => {
  const { batchId, stage } = req.body;
  try {
    const result = await contracts.fishTransfer.recordTransfer(batchId, stage);
  const receipt = result && result.receipt ? result.receipt : null;
  const event = receipt?.events?.find((e) => e.event === "TransferRecorded");
  const txHash = getTxHash(result);
    res.json({
      message: "Transfer recorded successfully",
      transferId: event?.args?.transferId?.toString(),
      txHash,
    });
  } catch (error) {
    console.error("Error recording transfer:", error);
    res
      .status(500)
      .json({ message: `Error recording transfer: ${error.message}` });
  }
});

// get transfer by id
router.get('/transfer/:transferId', async (req, res) => {
  try {
    const id = Number(req.params.transferId);
    if (isNaN(id) || id <= 0) return res.status(400).json({ message: 'Invalid transferId' });
    const t = await contracts.fishTransfer.transfers(id);
    // Transfer struct: transferId, batchId, stage, timestamp
    res.json({ transferId: t[0].toString(), batchId: t[1].toString(), stage: t[2], timestamp: t[3].toString() });
  } catch (error) {
    console.error('Error fetching transfer:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch transfer' });
  }
});

// to grant inspection permissions to new inspectors
router.post("/inspector/authorize", validateAddress, async (req, res) => {
  const { address } = req.body;
  try {
    // Find the pending request
    const requestIndex = pendingRequests.findIndex(req => 
      req.address.toLowerCase() === address.toLowerCase() && req.status === "pending"
    );
    
    if (requestIndex === -1) {
      return res.status(404).json({ message: "No pending request found for this address" });
    }
    
    // Call smart contract to authorize inspector
  const result = await contracts.inspectorAuthorization.authorizeInspector(address);
  // result may be { tx, receipt } or raw tx; wrapper already waits, so use receipt if needed
  const txHash = getTxHash(result);
    
    // Update request status to approved
    pendingRequests[requestIndex].status = "approved";
    pendingRequests[requestIndex].approvedAt = Math.floor(Date.now() / 1000);
  pendingRequests[requestIndex].txHash = txHash;
    
    // Add to approved inspectors cache if not already present
    if (!approvedInspectors.find(i => i.address.toLowerCase() === address.toLowerCase())) {
      approvedInspectors.push({ id: pendingRequests[requestIndex].id, address, timestamp: pendingRequests[requestIndex].timestamp, approvedAt: pendingRequests[requestIndex].approvedAt });
    }

    console.log(`✅ Inspector authorized: ${address} (TX: ${txHash})`);
    console.log(`📊 Remaining pending requests: ${pendingRequests.filter(r => r.status === "pending").length}`);
    
    res.json({ 
      message: "Inspector authorized successfully", 
      txHash,
      requestId: pendingRequests[requestIndex].id
    });
  } catch (error) {
    console.error("Error authorizing inspector:", error);
    res
      .status(500)
      .json({ message: `Error authorizing inspector: ${error.message}` });
  }
});

// revoke inspector
router.post("/inspector/revoke", validateAddress, async (req, res) => {
  const { address } = req.body;
  try {
  const result = await contracts.inspectorAuthorization.revokeInspector(address);
  const txHash = getTxHash(result);

  // Remove from approved inspectors cache
  approvedInspectors = approvedInspectors.filter(i => i.address.toLowerCase() !== address.toLowerCase());

  res.json({ message: "Inspector revoked successfully", txHash });
  } catch (error) {
    console.error("Error revoking inspector:", error);
    res.status(500).json({ message: `Error revoking inspector: ${error.message}` });
  }
});

// reject authorization request (government only)
router.post("/inspector/reject", validateAddress, async (req, res) => {
  const { address } = req.body;
  try {
    // Find the pending request
    const requestIndex = pendingRequests.findIndex(req => 
      req.address.toLowerCase() === address.toLowerCase() && req.status === "pending"
    );
    
    if (requestIndex === -1) {
      return res.status(404).json({ message: "No pending request found for this address" });
    }
    
    // Update request status to rejected
    pendingRequests[requestIndex].status = "rejected";
    pendingRequests[requestIndex].rejectedAt = Math.floor(Date.now() / 1000);
    
    console.log(`❌ Authorization request rejected for ${address}`);
    console.log(`📊 Remaining pending requests: ${pendingRequests.filter(r => r.status === "pending").length}`);
    
    res.json({ 
      message: "Authorization request rejected", 
      address,
      requestId: pendingRequests[requestIndex].id
    });
  } catch (error) {
    console.error("Error rejecting authorization:", error);
    res.status(500).json({ message: error.message || "Failed to reject authorization" });
  }
});

// check inspector status
router.get("/inspector/status/:address", async (req, res) => {
  const address = req.params.address;
  if (!ethers.isAddress(address)) return res.status(400).json({ message: "Invalid address" });
  try {
    const status = await contracts.inspectorAuthorization.authorizedInspectors(address);
    res.json({ address, authorized: Boolean(status) });
  } catch (error) {
    console.error("Error checking inspector status:", error);
    res.status(500).json({ message: error.message || "Failed to check inspector status" });
  }
});

// check inspector authorization status (for login)
router.get("/inspector/check/:address", async (req, res) => {
  const address = req.params.address;
  if (!ethers.isAddress(address)) return res.status(400).json({ message: "Invalid address" });
  try {
    const isAuthorized = await contracts.inspectorAuthorization.authorizedInspectors(address);
    
    // Check for pending request
    const pendingRequest = pendingRequests.find(req => 
      req.address.toLowerCase() === address.toLowerCase() && req.status === "pending"
    );
    
    // Check for rejected request
    const rejectedRequest = pendingRequests.find(req => 
      req.address.toLowerCase() === address.toLowerCase() && req.status === "rejected"
    );
    
    res.json({ 
      address, 
      isAuthorized: Boolean(isAuthorized),
      isPending: Boolean(pendingRequest),
      isRejected: Boolean(rejectedRequest),
      requestId: pendingRequest?.id || rejectedRequest?.id
    });
  } catch (error) {
    console.error("Error checking inspector authorization:", error);
    res.status(500).json({ message: error.message || "Failed to check authorization" });
  }
});

// request authorization (register as inspector)
router.post("/inspector/request-authorization", validateAddress, async (req, res) => {
  console.log("📝 Received authorization request:", req.body);
  const { address } = req.body;
  
  if (!address) {
    console.log("❌ Missing required field: address");
    return res.status(400).json({ message: "Address is required" });
  }
  
  try {
    // Check if address already has a pending request
    const existingRequest = pendingRequests.find(req => 
      req.address.toLowerCase() === address.toLowerCase() && req.status === "pending"
    );
    if (existingRequest) {
      return res.status(400).json({ message: "Address already has a pending request" });
    }
    
    // Check if address is already authorized
    const isAlreadyAuthorized = await contracts.inspectorAuthorization.authorizedInspectors(address);
    if (isAlreadyAuthorized) {
      return res.status(400).json({ message: "Address is already authorized as an inspector" });
    }
    
    // Create new pending request
    const newRequest = {
      id: requestIdCounter++,
      address: address,
      timestamp: Math.floor(Date.now() / 1000), // Unix timestamp
      status: "pending"
    };
    
    pendingRequests.push(newRequest);
    
    console.log(`✅ Authorization request from address: ${address} (ID: ${newRequest.id})`);
    console.log(`📊 Total pending requests: ${pendingRequests.length}`);
    
    res.json({
      message: "Authorization request submitted successfully",
      requestId: newRequest.id,
      address,
      status: "pending"
    });
  } catch (error) {
    console.error("❌ Error submitting authorization request:", error);
    res.status(500).json({ message: error.message || "Failed to submit authorization request" });
  }
});

// get pending authorization requests (government only)
router.get("/inspector/pending-requests", async (req, res) => {
  try {
    // Filter only pending requests
    const pendingOnly = pendingRequests.filter(req => req.status === "pending");
    
    console.log(`📋 Returning ${pendingOnly.length} pending requests`);
    
    res.json({ 
      requests: pendingOnly,
      count: pendingOnly.length
    });
  } catch (error) {
    console.error("Error fetching pending requests:", error);
    res.status(500).json({ message: error.message || "Failed to fetch pending requests" });
  }
});

// get authorized inspectors
router.get("/inspector/authorized-inspectors", async (req, res) => {
  try {
    // Return the in-memory approved inspectors cache
    res.json({ 
      inspectors: approvedInspectors
    });
  } catch (error) {
    console.error("Error fetching authorized inspectors:", error);
    res.status(500).json({ message: error.message || "Failed to fetch authorized inspectors" });
  }
});

// get government address
router.get("/inspector/government", async (req, res) => {
  try {
    // This would typically come from the contract or environment
    const governmentAddress = "0x5FC8d32690cc91D4c39d9d3abcBD16989F875707"; // Default Hardhat account
    res.json({ government: governmentAddress });
  } catch (error) {
    console.error("Error fetching government address:", error);
    res.status(500).json({ message: error.message || "Failed to fetch government address" });
  }
});

// verify government address authentication
router.post("/govt/verify", validateAddress, async (req, res) => {
  const { address } = req.body;
  try {
    // Get the government contract address from environment
    const govtContractAddress = process.env.GOVT_CONTRACT_ADDRESS || "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
    
    // Check if the provided address matches the government contract address
    const isAuthorized = address && address.toLowerCase() === govtContractAddress.toLowerCase();
    
    console.log(`Government verification attempt: ${address} vs ${govtContractAddress} = ${isAuthorized}`);
    
    res.json({ 
      address,
      govtContractAddress,
      isAuthorized,
      message: isAuthorized ? "Government access granted" : "Access denied - not authorized government address"
    });
  } catch (error) {
    console.error("Error verifying government address:", error);
    res.status(500).json({ message: error.message || "Failed to verify government address" });
  }
});

// adjust pricing based on sustainability and freshness of a specific listing
// router.post("/pricing/adjust/:listingId", async (req, res) => {
//   const { sustainabilityFactor, freshnessFactor } = req.body;
//   try {
//     const tx = await contracts.pricingAdjustment.adjustPrice(
//       req.params.listingId,
//       sustainabilityFactor,
//       freshnessFactor
//     );
//     await tx.wait();
//     res.json({ message: "Price adjusted successfully", txHash: tx.hash });
//   } catch (error) {
//     console.error("Error adjusting price:", error);
//     res
//       .status(500)
//       .json({ message: `Error adjusting price: ${error.message}` });
//   }
// });

router.post("/pricing/adjust/:listingId", async (req, res) => {
  const { listingId } = req.params;
  const { sustainabilityFactor, freshnessFactor } = req.body;

  try {
    // Input validation
    if (
      sustainabilityFactor === undefined ||
      freshnessFactor === undefined
    ) {
      return res.status(400).json({
        message: "Both sustainabilityFactor and freshnessFactor are required",
      });
    }

    // Fetch listing details for reference (optional, just to show user info)
    const listing = await contracts.fishMarketplace.getListingDetails(listingId);
    const basePrice = Number(listing[5]); // pricePerKg

    let txHash = null;
    let newPrice = basePrice;

    // Prefer using the PriceAdjustment contract if available
    if (contracts.priceAdjustment && typeof contracts.priceAdjustment.adjustPrice === 'function') {
      const result = await contracts.priceAdjustment.adjustPrice(
        listingId,
        sustainabilityFactor,
        freshnessFactor
      );
      txHash = getTxHash(result);

      // Fetch new price to confirm adjustment
      const updatedListing = await contracts.fishMarketplace.getListingDetails(listingId);
      newPrice = Number(updatedListing[5]);
    } else {
      // Fallback: compute adjusted price here and call marketplace directly
      const s = Number(sustainabilityFactor);
      const f = Number(freshnessFactor);
      const sMul = isNaN(s) ? 100 : s; // interpret as percentage
      const fMul = isNaN(f) ? 100 : f;
      newPrice = Math.floor((basePrice * sMul * fMul) / 10000);

      const result = await contracts.fishMarketplace.adjustListingPrice(Number(listingId), Number(newPrice));
      txHash = getTxHash(result);
    }

    res.json({
      message: "Price adjusted successfully",
      listingId,
      basePrice,
      sustainabilityFactor,
      freshnessFactor,
      newPrice,
      txHash,
    });
  } catch (error) {
    console.error("Error adjusting price:", error);
    res.status(500).json({
      message: error.reason || error.message || "Failed to adjust price",
    });
  }
});



// Report Stolen Batch
router.post("/govt/reportStolen", async (req, res) => {
  const { batchId } = req.body;

  try {
  const result = await contracts.govt.reportStolen(batchId);
  const txHash = getTxHash(result);
    res.json({
      message: "Batch reported as stolen",
      batchId,
      txHash
    });
  } catch (error) {
    console.error("Error reporting stolen batch:", error);
    res.status(500).json({ message: error.message || "Failed to report stolen batch" });
  }
});

// Pay Insurance for Dispute Batch
router.post("/govt/payInsurance/dispute", async (req, res) => {
  const { batchId, amount } = req.body;

  try {
    if (!batchId || isNaN(Number(batchId))) return res.status(400).json({ message: 'Invalid batchId' });
    if (amount === undefined || amount === null || amount === '') return res.status(400).json({ message: 'Amount is required' });

    // Convert amount (assumed in ETH) to wei for contract call
    let amountWei;
    try {
      amountWei = ethers.parseEther(amount.toString());
    } catch (e) {
      return res.status(400).json({ message: 'Invalid amount format; expected ETH string or number' });
    }

    const result = await contracts.govt.payInsuranceForDisputeBatch(Number(batchId), amountWei);
    const txHash = getTxHash(result);
    res.json({
      message: "Insurance paid for disputed batch",
      batchId,
      amount,
      txHash
    });
  } catch (error) {
    console.error("Error paying insurance for dispute:", error);
    res.status(500).json({ message: error.message || "Failed to pay insurance" });
  }
});

// Pay Insurance for Stolen Batch
router.post("/govt/payInsurance/stolen", async (req, res) => {
  const { batchId, amount } = req.body;

  try {
    if (!batchId || isNaN(Number(batchId))) return res.status(400).json({ message: 'Invalid batchId' });
    if (amount === undefined || amount === null || amount === '') return res.status(400).json({ message: 'Amount is required' });

    let amountWei;
    try {
      amountWei = ethers.parseEther(amount.toString());
    } catch (e) {
      return res.status(400).json({ message: 'Invalid amount format; expected ETH string or number' });
    }

    const result = await contracts.govt.payInsuranceForStolen(Number(batchId), amountWei);
    res.json({
      message: "Insurance paid for stolen batch",
      batchId,
      amount,
      txHash: getTxHash(result)
    });
  } catch (error) {
    console.error("Error paying insurance for stolen batch:", error);
    res.status(500).json({ message: error.message || "Failed to pay insurance" });
  }
});

// Buy Back Unsold Batch
router.post("/govt/buyBack", async (req, res) => {
  const { listingId, weight } = req.body;

  try {
    // Get provider
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    
    // 1. Fetch listing details to get fisher and price info
    const listing = await contracts.fishMarketplace.getListingDetails(Number(listingId));
    const fisherAddress = listing[2];
    const pricePerKg = BigInt(listing[5].toString());
    const totalPrice = (pricePerKg * BigInt(weight)).toString();
    
    // 2. Check govt contract's balance
    const govtAddress = process.env.GOVT_CONTRACT_ADDRESS;
    const govtBalance = await provider.getBalance(govtAddress);
    
    // 3. If insufficient balance, fund the govt contract
    if (govtBalance < BigInt(totalPrice)) {
      console.log(`Funding govt contract with ${totalPrice} wei...`);
      const signer = await provider.getSigner();
      const fundTx = await signer.sendTransaction({
        to: govtAddress,
        value: totalPrice
      });
      await fundTx.wait();
      console.log('Successfully funded govt contract');
    }

    // 4. Execute buyback as a two-step process:
    //    Step A: Record the buyback request on-chain via the Govt contract (no ETH required)
    //    Step B: From the govt wallet, call the marketplace.buyFish(...) with value so ETH flows
    //            from the govt wallet to the marketplace which will pay the fisherman.

    // Step A: record buyback on Govt contract using the configured govt owner wallet
    const govtAbi = require('../artifacts/contracts/Govt.sol/Govt.json').abi;
    const govtSigner = new ethers.Wallet(process.env.GOVT_PRIVATE_KEY, provider);
    const govtContract = new ethers.Contract(govtAddress, govtAbi, govtSigner);

    const recordTx = await govtContract.buyBackUnsoldBatch(Number(listingId), Number(weight));
    const recordReceipt = await recordTx.wait();
    console.log('✅ Buyback recorded on-chain (govt):', recordTx.hash);

    // Small delay to ensure nonce increments and chain processes the record tx
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Ensure govt contract has funds to execute the buyback; if not, fund it from backend default wallet
    const govtContractBalance = await provider.getBalance(govtAddress);
    const totalWei = BigInt(totalPrice);
    if (govtContractBalance < totalWei) {
      const funderWallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
      console.log('💸 Funding Govt contract to cover buyback:', ethers.formatEther(totalWei - govtContractBalance), 'ETH');
      const fundTx = await funderWallet.sendTransaction({ to: govtAddress, value: totalWei - govtContractBalance });
      await fundTx.wait();
      console.log('✅ Funded Govt contract for buyback');
    }

    // Step B: execute buyback on Govt contract - this call will be to the Govt contract and it will call marketplace internally
    // Use explicit nonce handling to avoid transaction ordering issues
    const execNonce = await provider.getTransactionCount(govtSigner.address);
    const execTx = await govtContract.executeBuyBack(Number(listingId), Number(weight), { value: totalWei, nonce: execNonce });
    const execReceipt = await execTx.wait();
    console.log('📤 Buyback executed by Govt contract:', execTx.hash);

    // Return transaction info and recipient details
    res.json({
      message: "Government buyback executed successfully",
      listingId,
      weight,
      fisher: fisherAddress,
      totalPrice,
      recordTxHash: getTxHash({ tx: recordTx, receipt: recordReceipt }),
      execTxHash: getTxHash({ tx: execTx, receipt: execReceipt })
    });
  } catch (error) {
    console.error("Error executing buyback:", error);
    res.status(500).json({ message: error.message || "Failed to execute buyback" });
  }
});

// ----------------------
// Auditor endpoints (no DB, live RPC/event decoding)
// ----------------------

// Helper: decode logs against known ABIs
const loadKnownABIs = () => {
  const abiPaths = [
    '../artifacts/contracts/Govt.sol/Govt.json',
    '../artifacts/contracts/FishMarketplace.sol/FishMarketplace.json',
    '../artifacts/contracts/FisheriesManagement.sol/FisheriesManagement.json',
    '../artifacts/contracts/FishTransfer.sol/FishTransfer.json',
    '../artifacts/contracts/InspectorAuthorization.sol/InspectorAuthorization.json'
  ];
  const abis = [];
  for (const p of abiPaths) {
    try {
      const a = require(p).abi;
      abis.push(a);
    } catch (e) {
      // ignore missing artifacts
    }
  }
  return abis;
};

const knownABIs = loadKnownABIs();

// Helper: recursively convert BigInt values to strings so JSON.stringify doesn't fail
function sanitizeForJson(input) {
  const seen = new WeakSet();
  function _sanitize(value) {
    if (typeof value === 'bigint') return value.toString();
    if (value === null || value === undefined) return value;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map(_sanitize);
    if (typeof value === 'object') {
      // Avoid circular
      try {
        if (seen.has(value)) return undefined;
        seen.add(value);
      } catch (e) {}
      const out = {};
      // Copy enumerable properties
      for (const k of Object.keys(value)) {
        try {
          out[k] = _sanitize(value[k]);
        } catch (e) {
          out[k] = undefined;
        }
      }
      return out;
    }
    // fallback for functions, symbols, etc.
    try { return value.toString(); } catch (e) { return undefined; }
  }
  return _sanitize(input);
}

// Decode a single log by trying all known ABIs
const tryDecodeLog = (log) => {
  for (const abi of knownABIs) {
    try {
      const iface = new ethers.Interface(abi);
      const parsed = iface.parseLog(log);
      if (parsed) return { parsed, contractAbi: abi };
    } catch (e) {
      // continue
    }
  }
  return null;
};

// GET /api/audit/tx/:txHash - return decoded tx + logs
router.get('/audit/tx/:txHash', async (req, res) => {
  let { txHash } = req.params;
  if (!txHash) return res.status(400).json({ message: 'Transaction hash is required' });
  txHash = String(txHash).trim();
  // If user pasted an etherscan or explorer URL, try to extract the hash
  const match = txHash.match(/0x[a-fA-F0-9]{64}/);
  if (match) txHash = match[0];
  // Allow 64-hex without 0x
  if (/^[a-fA-F0-9]{64}$/.test(txHash)) txHash = '0x' + txHash;
  // Basic validation for tx hash
  if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
    return res.status(400).json({ message: 'Invalid transaction hash format. Provide 0x-prefixed 64-byte hex hash or an explorer URL containing it.' });
  }

  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    // Try fetching both transaction and receipt; some nodes may only have receipts
    const [tx, receipt] = await Promise.allSettled([
      provider.getTransaction(txHash),
      provider.getTransactionReceipt(txHash)
    ]).then(results => results.map(r => r.status === 'fulfilled' ? r.value : null));

    if (!tx && !receipt) return res.status(404).json({ message: 'Transaction/receipt not found on RPC' });

    // Attempt to decode input if tx exists and tx.to matches a known contract ABI
    let decodedInput = null;
    if (tx && tx.to) {
      for (const abi of knownABIs) {
        try {
          const iface = new ethers.Interface(abi);
          try {
            decodedInput = iface.parseTransaction({ data: tx.data, value: tx.value });
            if (decodedInput) break;
          } catch (e) { /* not parsable with this ABI */ }
        } catch (e) {}
      }
    }

    // Decode logs from receipt if available
    const decodedLogs = [];
    if (receipt && Array.isArray(receipt.logs)) {
      for (const lg of receipt.logs) {
        const d = tryDecodeLog(lg);
        if (d && d.parsed) {
          decodedLogs.push({ name: d.parsed.name, args: d.parsed.args, logIndex: lg.logIndex, address: lg.address });
        } else {
          decodedLogs.push({ raw: lg });
        }
      }
    }

    res.json({ tx: sanitizeForJson(tx), receipt: sanitizeForJson(receipt), decodedInput: sanitizeForJson(decodedInput), decodedLogs: sanitizeForJson(decodedLogs) });
  } catch (error) {
    console.error('Audit tx error', error && error.stack ? error.stack : error);
    res.status(500).json({ message: error.message || 'Failed to fetch transaction' });
  }
});

// GET /api/audit/address/:addr - search by wallet address
router.get('/audit/address/:addr', async (req, res) => {
  const addr = req.params.addr;
  if (!addr || !ethers.isAddress(addr)) return res.status(400).json({ message: 'Invalid Ethereum address' });
  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');

    // If ETHERSCAN_API_KEY is provided and fetch exists, use it to fetch list of normal txs for the address
    const etherscanKey = process.env.ETHERSCAN_API_KEY || process.env.ETHERSCAN;
    let txs = [];
    if (etherscanKey && typeof fetch !== 'undefined') {
      try {
        const url = `https://api.etherscan.io/api?module=account&action=txlist&address=${addr}&startblock=0&endblock=99999999&sort=asc&apikey=${etherscanKey}`;
        const resp = await fetch(url);
        const json = await resp.json();
        if (json.status == '1' && Array.isArray(json.result)) {
          txs = json.result;
        }
      } catch (e) {
        console.warn('Etherscan fetch failed or fetch is not available; falling back to event-only search');
      }
    }

    // Gather contract events across known contracts and filter for occurrences of the address in args
    const events = [];
    const latest = await provider.getBlockNumber();
    // Allow a configurable start block to avoid scanning entire chain for large networks
    const fromBlock = Number(process.env.AUDIT_FROM_BLOCK || 0);

    const envCandidates = [
      process.env.GOVT_CONTRACT_ADDRESS,
      process.env.FISH_MARKETPLACE_CONTRACT_ADDRESS,
      process.env.FISHERIES_MANAGEMENT_CONTRACT_ADDRESS,
      process.env.FISH_TRANSFER_CONTRACT_ADDRESS,
      process.env.INSPECTOR_AUTHORIZATION_CONTRACT_ADDRESS
    ].filter(Boolean);

    for (const abi of knownABIs) {
      for (const contractAddr of envCandidates) {
        try {
          const logs = await provider.getLogs({ address: contractAddr, fromBlock, toBlock: latest });
          const iface = new ethers.Interface(abi);
          for (const lg of logs) {
            try {
              const parsed = iface.parseLog(lg);
              // Check if any arg equals the address
              let includes = false;
              for (const a of Object.values(parsed.args)) {
                try {
                  if (a && a.toString && a.toString().toLowerCase() === addr.toLowerCase()) {
                    includes = true; break;
                  }
                } catch (e) {}
              }
              if (includes) {
                events.push({ contract: contractAddr, name: parsed.name, args: parsed.args, blockNumber: lg.blockNumber, txHash: lg.transactionHash });
              }
            } catch (e) { /* not this iface */ }
          }
        } catch (e) {
          console.warn(`Skipping logs for ${contractAddr}:`, e && e.message ? e.message : e);
        }
      }
    }

  res.json({ txs: sanitizeForJson(txs), events: sanitizeForJson(events) });
  } catch (error) {
    console.error('Audit address error', error && error.stack ? error.stack : error);
    res.status(500).json({ message: error.message || 'Failed to search address' });
  }
});

// GET /api/audit/batch/:batchId - find events related to a batchId by decoding logs
router.get('/audit/batch/:batchId', async (req, res) => {
  const batchId = req.params.batchId;
  if (!batchId) return res.status(400).json({ message: 'Batch id is required' });
  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    const latest = await provider.getBlockNumber();
    const results = [];

    const fromBlock = Number(process.env.AUDIT_FROM_BLOCK || 0);

    const envCandidates = [
      process.env.GOVT_CONTRACT_ADDRESS,
      process.env.FISH_MARKETPLACE_CONTRACT_ADDRESS,
      process.env.FISHERIES_MANAGEMENT_CONTRACT_ADDRESS,
      process.env.FISH_TRANSFER_CONTRACT_ADDRESS,
      process.env.INSPECTOR_AUTHORIZATION_CONTRACT_ADDRESS
    ].filter(Boolean);

    for (const contractAddr of envCandidates) {
      try {
        const logs = await provider.getLogs({ address: contractAddr, fromBlock, toBlock: latest });
        for (const lg of logs) {
          const d = tryDecodeLog(lg);
          if (d && d.parsed) {
            // check for args.batchId or args.listingId
            const args = d.parsed.args;
            const maybe = (args.batchId || args.listingId || args[0]);
            try {
              if (maybe && maybe.toString && maybe.toString() === batchId.toString()) {
                results.push({ contract: contractAddr, name: d.parsed.name, args: d.parsed.args, txHash: lg.transactionHash, blockNumber: lg.blockNumber });
              }
            } catch (e) {}
          }
        }
      } catch (e) {
        console.warn(`Skipping logs for ${contractAddr} during batch scan:`, e && e.message ? e.message : e);
      }
    }

  res.json({ results: sanitizeForJson(results) });
  } catch (error) {
    console.error('Audit batch error', error && error.stack ? error.stack : error);
    res.status(500).json({ message: error.message || 'Failed to search batch' });
  }
});


// Fund Management
router.post("/govt/deposit", async (req, res) => {
  const { value } = req.body;
  try {
    const result = await contracts.govt.deposit({ value: ethers.parseEther(value.toString()) });
    const txHash = getTxHash(result);
    res.json({ message: "Funds deposited successfully", txHash });
  } catch (error) {
    console.error("Error depositing funds:", error);
    res.status(500).json({ message: error.message || "Deposit failed" });
  }
});
router.post("/govt/withdraw", async (req, res) => {
  const { amount, to } = req.body;
  try {
    const result = await contracts.govt.withdraw(
      ethers.parseEther(amount.toString()),
      to
    );
    const txHash = getTxHash(result);
    res.json({ message: "Withdrawal successful", txHash });
  } catch (error) {
    console.error("Error withdrawing funds:", error);
    res.status(500).json({ message: error.message || "Withdrawal failed" });
  }
});


// Set Linked Contracts (admin-only)
router.post("/govt/setContracts", async (req, res) => {
  const { fisheriesAddress, inspectorAuthAddress, marketplaceAddress } = req.body;

  try {
    await contracts.govt.setFisheriesManagement(fisheriesAddress);
    await contracts.govt.setInspectorAuthorization(inspectorAuthAddress);
    await contracts.govt.setMarketplace(marketplaceAddress);

    res.json({ message: "Linked contracts updated successfully" });
  } catch (error) {
    console.error("Error setting linked contracts:", error);
    res.status(500).json({ message: error.message || "Failed to set linked contracts" });
  }
});

// get government contract balance
router.get('/govt/balance', async (req, res) => {
  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    const govtAddress = process.env.GOVT_CONTRACT_ADDRESS;
    if (!govtAddress) return res.status(500).json({ message: 'Govt contract address not configured' });
    const balance = await provider.getBalance(govtAddress);
    res.json({ govtAddress, balance: ethers.formatEther(balance) });
  } catch (error) {
    console.error('Error fetching govt balance:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch govt balance' });
  }
});

// get linked contract addresses from Govt
router.get('/govt/addresses', async (req, res) => {
  try {
    const fisheriesAddr = await contracts.govt.fisheries();
    const inspectorAddr = await contracts.govt.inspectorAuth();
    const marketplaceAddr = await contracts.govt.marketplace();
    res.json({ fisheriesAddr, inspectorAddr, marketplaceAddr });
  } catch (error) {
    console.error('Error fetching govt linked addresses:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch linked addresses' });
  }
});





// Raise dispute on a batch
router.post("/fisheries/raiseDispute", async (req, res) => {
  const { batchId, reason } = req.body;

  if (!batchId || isNaN(batchId)) {
    return res.status(400).json({ message: "Invalid batch ID" });
  }

  if (!reason || reason.trim() === '') {
    return res.status(400).json({ message: "Dispute reason is required" });
  }

  try {
    console.log('📝 Raising dispute for batch', batchId, 'with reason:', reason);

    // Get the marketplace listing for this batch to remove it
    const nextId = await contracts.fishMarketplace.nextListingId();
    const n = Number(nextId);
    let listingIdToRemove = null;

    // Find the listing for this batch
    for (let i = 1; i < n; i++) {
      const listing = await contracts.fishMarketplace.getListingDetails(i);
      if (Number(listing[1]) === Number(batchId)) {
        listingIdToRemove = i;
        break;
      }
    }

    // Mark the batch as disputed on-chain using raiseDispute (onlyGovernment)
    console.log('🔄 Calling FisheriesManagement.raiseDispute for batch', batchId);
    const result = await contracts.fisheriesManagement.raiseDispute(Number(batchId), reason || "");
    const txHash = getTxHash(result);
    console.log('✅ Dispute raised on-chain, tx:', txHash);

    // Remove from marketplace if it was listed
    if (listingIdToRemove) {
      try {
        // Remove from tracking maps
        if (pendingListings.has(listingIdToRemove)) {
          pendingListings.delete(listingIdToRemove);
        }
        if (unsoldListings.has(listingIdToRemove)) {
          unsoldListings.delete(listingIdToRemove);
        }
        console.log(`📋 Removed listing ${listingIdToRemove} for disputed batch ${batchId}`);
      } catch (e) {
        console.warn('Error removing disputed batch from listings:', e);
      }
    }
    
    res.json({ 
      message: "Dispute raised successfully. Call resolveDispute to process payment.", 
      txHash,
      reason: reason.trim(),
      removedListingId: listingIdToRemove,
      nextStep: "Call POST /api/fisheries/resolveDispute with batchId to process payment"
    });
  } catch (error) {
    console.error("Error raising dispute:", error);
    res.status(500).json({ 
      message: error.reason || error.message || "Failed to raise dispute" 
    });
  }
});// Resolve dispute on a batch and compensate fisherman
router.post("/fisheries/resolveDispute", async (req, res) => {
  const { batchId } = req.body;

  if (!batchId || isNaN(batchId)) {
    return res.status(400).json({ message: "Invalid batch ID" });
  }

  try {
    console.log('🔄 Starting dispute resolution for batch', batchId);

    // Get provider for balance checks and a wallet to fund the Govt contract if needed
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');

    // Get the batch details to find the fisherman's address and pricing
    const batch = await contracts.fisheriesManagement.getFishBatch(Number(batchId));

    // Validate batch is actually in dispute
    if (!batch[5]) { // inDispute is at index 5
      console.error('❌ Batch', batchId, 'is not marked as disputed on-chain');
      return res.status(400).json({ message: 'Batch is not in dispute. Call raiseDispute first.' });
    }

    const fishermanAddress = batch[1];
    const batchWeight = BigInt(batch[2].toString());
    const pricePerKg = BigInt(batch[3].toString());

    // Compute full compensation as remaining weight * pricePerKg (both stored in wei units)
    const compensationInWei = batchWeight * pricePerKg;
    console.log('💰 Computed compensation:', ethers.formatEther(compensationInWei), 'ETH');
    console.log('   For fisherman:', fishermanAddress);

    // Check govt contract balance
    const govtAddress = process.env.GOVT_CONTRACT_ADDRESS;
    let govtBalance = await provider.getBalance(govtAddress);
    console.log('💳 Govt contract balance:', ethers.formatEther(govtBalance), 'ETH');

    // If govt contract doesn't have enough ETH, fund it from configured PRIVATE_KEY wallet
    if (govtBalance < compensationInWei) {
      const shortfall = compensationInWei - govtBalance;
      console.log('💸 Funding shortfall of', ethers.formatEther(shortfall), 'ETH');
      const backendPrivateKey = process.env.PRIVATE_KEY;
      if (!backendPrivateKey) {
        return res.status(500).json({ message: 'Server missing PRIVATE_KEY to fund government contract' });
      }
      const funderWallet = new ethers.Wallet(backendPrivateKey, provider);
      const fundTx = await funderWallet.sendTransaction({ to: govtAddress, value: shortfall });
      await fundTx.wait();
      console.log('✅ Successfully funded govt contract');
      // refresh balance
      govtBalance = await provider.getBalance(govtAddress);
      console.log('💳 New govt contract balance:', ethers.formatEther(govtBalance), 'ETH');
    }

    // Get initial balances
    const fisherBalanceBefore = await provider.getBalance(fishermanAddress);
    console.log('💰 Fisherman balance before:', ethers.formatEther(fisherBalanceBefore), 'ETH');

    // First call Govt contract to validate and record the payment
    console.log('🔄 Step 1/2: Calling Govt contract to validate and record payment...');
    console.log('   Govt owner:', new ethers.Wallet(process.env.GOVT_PRIVATE_KEY).address);
    console.log('   Govt contract:', process.env.GOVT_CONTRACT_ADDRESS);
    console.log('   Fisherman:', fishermanAddress);
    
    const govtContract = new ethers.Contract(
      process.env.GOVT_CONTRACT_ADDRESS,
      require('../artifacts/contracts/Govt.sol/Govt.json').abi,
      new ethers.Wallet(process.env.GOVT_PRIVATE_KEY, provider)
    );
    
    // Record payment in Govt contract (no ETH sent)
    const recordTx = await govtContract.payInsuranceForDisputeBatch(Number(batchId), compensationInWei);
    const recordReceipt = await recordTx.wait();
    console.log('✅ Payment recorded on-chain:', recordTx.hash);

    // Wait a moment for nonce to update
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Get latest nonce for the wallet
    const govtWallet = new ethers.Wallet(process.env.GOVT_PRIVATE_KEY, provider);
    const nonce = await provider.getTransactionCount(govtWallet.address);
    console.log('🔄 Step 2/2: Sending', ethers.formatEther(compensationInWei), 'ETH directly to fisherman...');
    console.log('   Using nonce:', nonce);
    
    // Send with explicit nonce
    const paymentTx = await govtWallet.sendTransaction({
      to: fishermanAddress,
      value: compensationInWei,
      nonce: nonce
    });
    console.log('📤 Payment tx submitted:', paymentTx.hash);
    
    // Wait for transaction and check fisherman's balance after
    const paymentReceipt = await paymentTx.wait();
    const paymentTxHash = paymentTx.hash;
    
    // Get final balances
    const fisherBalanceAfter = await provider.getBalance(fishermanAddress);
    console.log('💰 Fisherman balance after:', ethers.formatEther(fisherBalanceAfter), 'ETH');
    console.log('💰 Balance change:', ethers.formatEther(fisherBalanceAfter - fisherBalanceBefore), 'ETH');
    
    console.log('✅ Payment transaction confirmed:', paymentTxHash);

  // Verify the receipt from the recording transaction contains the InsurancePaidForDisputeBatch event
  const receipt = recordReceipt || null;
  let eventFound = false;
  try {
    if (receipt && Array.isArray(receipt.logs)) {
      

      const govtABI = require('../artifacts/contracts/Govt.sol/Govt.json').abi;
      const iface = new ethers.Interface(govtABI);
      const topic0 = ethers.id('InsurancePaidForDisputeBatch(uint256,address,uint256)');

      for (const log of receipt.logs) {
        // 1) Try to parse with ABI
        try {
          const parsed = iface.parseLog(log);
          if (parsed && parsed.name === 'InsurancePaidForDisputeBatch') {
            // Support both positional and named args
            const evBatchId = Number(parsed.args.batchId?.toString?.() || parsed.args[0]?.toString?.());
            if (evBatchId === Number(batchId)) {
              eventFound = true;
              console.log('✅ Found InsurancePaidForDisputeBatch event for batch', batchId, 'via parseLog');
              break;
            }
          }
        } catch (e) {
          // Not parseable with this ABI - try topic-based detection
          try {
            if (log.topics && log.topics[0] === topic0) {
              // batchId is indexed -> stored in topics[1]
              const topicBatchHex = log.topics[1];
              const evBatchId = Number(BigInt(topicBatchHex));
              console.log('  matched by topic signature. evBatchId=', evBatchId);
              if (evBatchId === Number(batchId)) {
                eventFound = true;
                console.log('✅ Found InsurancePaidForDisputeBatch event for batch', batchId, 'via topic match');
                break;
              }
            }
          } catch (e2) {
            // skip
          }
        }
      }
    }
  } catch (e) {
    console.warn('Error while parsing payment receipt logs for verification:', e && e.message ? e.message : e);
  }

    if (!eventFound) {
      console.error('❌ Payment transaction did not emit InsurancePaidForDisputeBatch event');
      return res.status(500).json({ message: 'Payment did not complete on-chain (no event found). Check node logs.' });
    }

    console.log('🎉 Dispute resolution complete. Payment confirmed on-chain.');
    res.json({ 
      message: "Dispute resolved and compensation paid successfully",
      batchId: Number(batchId),
      fisherman: fishermanAddress,
      compensationWei: compensationInWei.toString(),
      compensationEth: ethers.formatEther(compensationInWei),
      paymentTxHash
    });
  } catch (error) {
    console.error("Error resolving dispute:", error);
    res.status(500).json({ 
      message: error.reason || error.message || "Failed to resolve dispute" 
    });
  }
});

module.exports = router;

// Rebuild approved inspectors cache at module load
(async () => {
  try {
    await rebuildApprovedInspectors();
  } catch (e) {
    console.warn('rebuildApprovedInspectors failed at startup:', e && e.message ? e.message : e);
  }
})();

// Developer debug: fetch transaction receipt and parse events where possible
router.get('/debug/tx/:txHash', async (req, res) => {
  const txHash = req.params.txHash;
  try {
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found yet' });

    // Try to parse logs using known ABIs
    const parsed = [];
    const tryParseWithAbi = (address, abi) => {
      try {
        const iface = new ethers.Interface(abi);
        for (const log of receipt.logs.filter(l => l.address && l.address.toLowerCase() === (address||'').toLowerCase())) {
          try {
            const p = iface.parseLog(log);
            parsed.push({ address: log.address, name: p.name, args: p.args });
          } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
    };

    // Attempt parse with marketplace ABI
    try {
      const marketAddr = process.env.MARKETPLACE_CONTRACT_ADDRESS || null;
      const marketABI = require('../artifacts/contracts/FishMarketplace.sol/FishMarketplace.json').abi;
      if (marketABI) tryParseWithAbi(marketAddr, marketABI);
    } catch (e) { /* ignore */ }

  res.json({ receipt: sanitizeForJson(receipt), parsedLogs: sanitizeForJson(parsed) });
  } catch (error) {
    console.error('Error fetching tx receipt:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch tx receipt' });
  }
});
