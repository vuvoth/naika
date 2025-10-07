import { CoordinatorInnerModule, Hash, IkaClient, IkaTransaction, SessionsManagerModule, SignatureAlgorithm, getNetworkConfig, publicKeyFromDWalletOutput } from "@ika.xyz/sdk";
import { SuiClient } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { createEmptyIkaToken, destroyEmptyIkaToken, executeTransaction, mkSigner } from "./index.js";



export function createSuiClient() {
  return new SuiClient({
    url: 'https://fullnode.testnet.sui.io:443',
  });
}

export function createIkaClient(suiClient) {
  return new IkaClient({
    suiClient,
    config: getNetworkConfig('testnet'),
  });
}



export async function presign(
  ikaClient,
  suiClient,
  dWallet,
  signatureAlgorithm,
) {
  const transaction = new Transaction();

  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
  });

  const emptyIKACoin = createEmptyIkaToken(transaction, ikaClient.ikaConfig);

  const unverifiedPresignCap = ikaTransaction.requestPresign({
    dWallet,
    signatureAlgorithm,
    ikaCoin: emptyIKACoin,
    suiCoin: transaction.gas,
  });

  let signer = mkSigner();
  transaction.transferObjects([unverifiedPresignCap], signer.toSuiAddress());

  destroyEmptyIkaToken(transaction, ikaClient.ikaConfig, emptyIKACoin);

  const result = await executeTransaction(suiClient, transaction);

  const presignRequestEvent = result.events?.find((event) => {
    return event.type.includes('PresignRequestEvent')
  });

  return SessionsManagerModule.DWalletSessionEvent(
    CoordinatorInnerModule.PresignRequestEvent,
  ).fromBase64(presignRequestEvent?.bcs);
}


export async function signPublicUserShare(
  ikaClient,
  suiClient,
  dWallet,
  presign,
  message,
  hashScheme,
  signatureAlgorithm,
) {
  const transaction = new Transaction();

  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
  });

  const verifiedPresignCap = ikaTransaction.verifyPresignCap({
    presign,
  });

  const emptyIKACoin = createEmptyIkaToken(transaction, ikaClient.ikaConfig);

  // Use appropriate signing method based on DWallet type
  if (dWallet.kind === 'imported-key-shared') {
    const importedKeyMessageApproval = ikaTransaction.approveImportedKeyMessage({
      dWalletCap: dWallet.dwallet_cap_id,
      signatureAlgorithm,
      hashScheme,
      message,
    });

    await ikaTransaction.requestSignWithImportedKey({
      dWallet,
      importedKeyMessageApproval,
      verifiedPresignCap,
      presign,
      message,
      hashScheme,
      ikaCoin: emptyIKACoin,
      suiCoin: transaction.gas,
    });
  } else {
    const messageApproval = ikaTransaction.approveMessage({
      dWalletCap: dWallet.dwallet_cap_id,
      signatureAlgorithm,
      hashScheme,
      message,
    });

    await ikaTransaction.requestSign({
      dWallet,
      messageApproval,
      verifiedPresignCap,
      presign,
      message,
      hashScheme,
      ikaCoin: emptyIKACoin,
      suiCoin: transaction.gas,
    });
  }

  destroyEmptyIkaToken(transaction, ikaClient.ikaConfig, emptyIKACoin);

  await executeTransaction(suiClient, transaction);
}


function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const dwalletID = "0x4691ee7fc020d1d8f2eab5c7007a9630ab0626cc0198e29668ec7161707ace48";
  let suiClient = createSuiClient()
  let ikaClient = createIkaClient(suiClient);
  await ikaClient.initialize()
  const dWallet = await ikaClient.getDWalletInParticularState(dwalletID, "Active");

  const presignRequestEvent = await presign(
    ikaClient,
    suiClient,
    dWallet,
    SignatureAlgorithm.ECDSA,
  );

  await delay(5000);
  //console.log(await suiClient.getObject({ id: presignRequestEvent.event_data.presign_id, options: { showBcs: true } }));
  const presignObject = await ikaClient.getPresignInParticularState(
    presignRequestEvent.event_data.presign_id,
    'Completed',
  );


  const publicDWallet = await ikaClient.getDWalletInParticularState(dwalletID, 'Active');

  console.log(publicDWallet);
  await signPublicUserShare(
    ikaClient,
    suiClient,
    publicDWallet,
    presignObject,
    new TextEncoder().encode('hello world'),
    Hash.KECCAK256,
    SignatureAlgorithm.ECDSA,
  );
}


main().catch(console.log)
