const { ethers } = require("ethers");

async function main() {
  const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8545");

  console.log("🚀 Listening for new blocks on Hardhat node...");
  console.log("--------------------------------------------------");

  provider.on("block", async (blockNumber) => {
    try {
      console.log(`\n🧱 New Block Mined: #${blockNumber}`);

      const block = await provider.getBlock(blockNumber, true);
      if (!block || !block.transactions || block.transactions.length === 0) {
        console.log("No transactions in this block.");
        return;
      }

      for (const tx of block.transactions) {
        // Skip invalid txs
        if (!tx || !tx.hash) continue;

        let receipt;
        try {
          receipt = await provider.getTransactionReceipt(tx.hash);
        } catch (err) {
          console.warn(`⚠️ Skipping invalid transaction: ${tx.hash}`);
          continue;
        }

        console.log(`
🔹 Tx Hash: ${tx.hash}
   From: ${tx.from}
   To: ${tx.to || "Contract creation"}
   Value: ${ethers.formatEther(tx.value)} ETH
   Gas Used: ${receipt?.gasUsed ? receipt.gasUsed.toString() : "N/A"}
   Gas Price: ${tx.gasPrice ? ethers.formatUnits(tx.gasPrice, "gwei") : "N/A"} gwei
   Status: ${receipt?.status === 1 ? "✅ Success" : "❌ Failed"}
   Nonce: ${tx.nonce}
   Data: ${tx.data && tx.data !== "0x" ? tx.data.slice(0, 40) + "..." : "0x"}
        `);
      }
    } catch (error) {
      console.error("❌ Error processing block:", error.message);
    }
  });
}

main().catch(console.error);
