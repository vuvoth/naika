import { fromBase64, toHex } from '@mysten/bcs';
import { SuiClient } from '@mysten/sui/client';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { randomBytes } from '@noble/hashes/utils.js';
import { UserShareEncryptionKeys, Curve, IkaTransaction, IkaClient, getNetworkConfig, SessionsManagerModule, CoordinatorInnerModule, prepareDKGSecondRoundAsync } from '@ika.xyz/sdk';
import { Transaction } from '@mysten/sui/transactions';
import "dotenv/config";
import { bech32 } from 'bech32';
import * as bip39 from '@scure/bip39';


export function destroyEmptyIkaToken(
  tx,
  ikaConfig,
  ikaToken,
) {
  return tx.moveCall({
    target: `0x2::coin::destroy_zero`,
    arguments: [ikaToken],
    typeArguments: [`${ikaConfig.packages.ikaPackage}::ika::IKA`],
  });
}

export async function generateKeypair() {
  // let seed = await bip39.mnemonicToSeed(process.env.MNEMONIC);
  // const userKeypair = Ed25519Keypair.deriveKeypairFromSeed(toHex(seed));
  const seed = new Uint8Array(randomBytes(32));
  const userKeypair = Ed25519Keypair.deriveKeypairFromSeed(toHex(new Uint8Array(randomBytes(32))));
  const userShareEncryptionKeys = await UserShareEncryptionKeys.fromRootSeedKey(
    seed,
    Curve.SECP256K1,
  );

  return {
    userShareEncryptionKeys,
    signerAddress: userKeypair.getPublicKey().toSuiAddress(),
    signerPublicKey: userKeypair.getPublicKey().toRawBytes(),
  };
}

export function createSuiClient() {
  return new SuiClient({
    url: 'https://fullnode.testnet.sui.io:443',
  });
}

export function mkSigner() {
  if (process.env.ENCODE_SK) {
    let sk = fromBase64(process.env.ENCODE_SK);
    return Ed25519Keypair.fromSecretKey(sk.slice(1));
  }
  if (process.env.MNEMONIC) {
    return Ed25519Keypair.deriveKeypair(process.env.MNEMONIC);
  }
  throw new Error(
    "Missing required environment variable: Please set either ENCODE_SK or MNEMONIC.",
  );
}

export function createIkaClient(suiClient) {
  return new IkaClient({
    suiClient,
    config: getNetworkConfig('testnet'),
  });
}

export async function executeTransaction(suiClient, transaction) {
  return suiClient.signAndExecuteTransaction({
    transaction,
    signer: mkSigner(),
    options: {
      showEvents: true,
    },
  });
}

async function registerEncryptionKey(ikaClient, suiClient, userShares) {
  const transaction = new Transaction();
  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
    userShareEncryptionKeys: userShares
  })

  await ikaTransaction.registerEncryptionKey({
    curve: Curve.SECP256K1
  })

  const result = await executeTransaction(suiClient, transaction);

  const createdEncryptionKeyEvent = result.events?.find((event) => {
    return event.type.includes('CreatedEncryptionKeyEvent');
  });

  return CoordinatorInnerModule.CreatedEncryptionKeyEvent.fromBase64(
    createdEncryptionKeyEvent?.bcs,
  );
}

export function createEmptyIkaToken(tx, ikaConfig) {
  return tx.moveCall({
    target: `0x2::coin::zero`,
    arguments: [],
    typeArguments: [`${ikaConfig.packages.ikaPackage}::ika::IKA`],
  });
}


export async function requestDKGFirstRound(
  ikaClient,
  suiClient
) {
  let signer = mkSigner();
  const transaction = new Transaction();

  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
  });

  const emptyIKACoin = createEmptyIkaToken(transaction, ikaClient.ikaConfig);

  const dwalletCap = await ikaTransaction.requestDWalletDKGFirstRoundAsync({
    curve: 0,
    ikaCoin: emptyIKACoin,
    suiCoin: transaction.gas,
  });

  transaction.transferObjects([dwalletCap], signer.toSuiAddress());

  destroyEmptyIkaToken(transaction, ikaClient.ikaConfig, emptyIKACoin);

  const result = await executeTransaction(suiClient, transaction);

  const startDKGFirstRoundEvents = result.events
    ?.map((event) =>
      event.type.includes('DWalletDKGFirstRoundRequestEvent') &&
        event.type.includes('DWalletSessionEvent')
        ? SessionsManagerModule.DWalletSessionEvent(
          CoordinatorInnerModule.DWalletDKGFirstRoundRequestEvent,
        ).fromBase64(event.bcs)
        : null,
    )
    .filter(Boolean);

  const dwalletID = startDKGFirstRoundEvents?.[0]?.event_data.dwallet_id;
  const sessionIdentifierPreimage = startDKGFirstRoundEvents?.[0]?.session_identifier_preimage;

  return {
    dwalletID: dwalletID,
    sessionIdentifierPreimage: new Uint8Array(sessionIdentifierPreimage),
  };
}

export async function requestDkgSecondRound(
  ikaClient,
  suiClient,
  dWallet,
  dkgSecondRoundRequestInput,
  userShareEncryptionKeys,
) {
  const transaction = new Transaction();

  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
    userShareEncryptionKeys,
  });

  const emptyIKACoin = createEmptyIkaToken(transaction, ikaClient.ikaConfig);

  ikaTransaction.requestDWalletDKGSecondRound({
    dWalletCap: dWallet.dwallet_cap_id,
    dkgSecondRoundRequestInput,
    ikaCoin: emptyIKACoin,
    suiCoin: transaction.gas,
  });

  destroyEmptyIkaToken(transaction, ikaClient.ikaConfig, emptyIKACoin);

  const result = await executeTransaction(suiClient, transaction);

  const dkgSecondRoundRequestEvent = result.events?.find((event) => {
    return (
      event.type.includes('DWalletDKGSecondRoundRequestEvent') &&
      event.type.includes('DWalletSessionEvent')
    );
  });

  return SessionsManagerModule.DWalletSessionEvent(
    CoordinatorInnerModule.DWalletDKGSecondRoundRequestEvent,
  ).fromBase64(dkgSecondRoundRequestEvent?.bcs);
}

async function acceptEncryptedUserShare(
  ikaClient,
  suiClient,
  dWallet,
  userPublicOutput,
  secondRoundMoveResponse,
  userShareEncryptionKeys,
) {
  const transaction = new Transaction();

  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
    userShareEncryptionKeys,
  });

  await ikaTransaction.acceptEncryptedUserShare({
    dWallet,
    userPublicOutput,
    encryptedUserSecretKeyShareId:
      secondRoundMoveResponse.event_data.encrypted_user_secret_key_share_id,
  });

  await executeTransaction(suiClient, transaction);
}


export async function makeDWalletUserSecretKeySharesPublic(
  ikaClient,
  suiClient,
  dWallet,
  secretShare,
) {
  const transaction = new Transaction();

  const ikaTransaction = new IkaTransaction({
    ikaClient,
    transaction,
  });

  const emptyIKACoin = createEmptyIkaToken(transaction, ikaClient.ikaConfig);

  ikaTransaction.makeDWalletUserSecretKeySharesPublic({
    dWallet,
    secretShare,
    ikaCoin: emptyIKACoin,
    suiCoin: transaction.gas,
  });

  destroyEmptyIkaToken(transaction, ikaClient.ikaConfig, emptyIKACoin);

  await executeTransaction(suiClient, transaction);
}

export async function createShareDwallet() {
  let keypairs = await generateKeypair();
  let suiClient = createSuiClient()
  let ikaClient = createIkaClient(suiClient);
  await ikaClient.initialize()


  const { dwalletID, sessionIdentifierPreimage } = await requestDKGFirstRound(ikaClient, suiClient);

  await registerEncryptionKey(ikaClient, suiClient, keypairs.userShareEncryptionKeys);
  const dWallet = await ikaClient.getDWalletInParticularState(
    dwalletID,
    'AwaitingUserDKGVerificationInitiation',
    {
      timeout: 300000,
    }
  );

  const dkgSecondRoundRequestInput = await prepareDKGSecondRoundAsync(
    ikaClient,
    dWallet,
    sessionIdentifierPreimage,
    keypairs.userShareEncryptionKeys,
  );

  const secondRoundMoveResponse = await requestDkgSecondRound(
    ikaClient,
    suiClient,
    dWallet,
    dkgSecondRoundRequestInput,
    keypairs.userShareEncryptionKeys,
  );

  const awaitingKeyHolderSignatureDWallet = await ikaClient.getDWalletInParticularState(
    dwalletID,
    'AwaitingKeyHolderSignature',
  );
  await acceptEncryptedUserShare(
    ikaClient,
    suiClient,
    awaitingKeyHolderSignatureDWallet,
    dkgSecondRoundRequestInput.userPublicOutput,
    secondRoundMoveResponse,
    keypairs.userShareEncryptionKeys,
  );

  const activeDWallet = await ikaClient.getDWalletInParticularState(dwalletID, 'Active');

  const encryptedUserSecretKeyShare = await ikaClient.getEncryptedUserSecretKeyShare(
    secondRoundMoveResponse.event_data.encrypted_user_secret_key_share_id,
  );

  const { secretShare } = await keypairs.userShareEncryptionKeys.decryptUserShare(
    activeDWallet,
    encryptedUserSecretKeyShare,
    await ikaClient.getProtocolPublicParameters(activeDWallet),
  );

  await makeDWalletUserSecretKeySharesPublic(
    ikaClient,
    suiClient,
    activeDWallet,
    secretShare,
  );

  console.log(dwalletID);
}

