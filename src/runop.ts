/**
 * runop：演示一条 ERC-4337 UserOperation 从准备到上链的完整路径。
 *
 * ---------------------------------------------------------------------------
 * 一、AA 钱包（本仓库为 SimpleAccount）是如何「创建」的
 * ---------------------------------------------------------------------------
 * 1. 地址是**确定性**算出来的，不是先部署再随机得到地址：
 *    owner（下面的 ethersSigner）+ SimpleAccountFactory + index（AA_INDEX）
 *    共同决定合约地址，逻辑见 testutils.getAccountAddress / AASigner.syncAccount。
 * 2. **首次**真正需要链上存在合约时，发生在第一次发送 UserOperation：
 *    AASigner._createUserOperation 若发现链上尚无代码（phantom），会把
 *    `initCode` 设为 factory.createAccount(owner, salt) 的编码；EntryPoint
 *    在处理该 UserOp 时执行 initCode，完成 CREATE2 部署，之后同一地址不再带 initCode。
 * 3. 本脚本在「能发 UserOp」之前还会：
 *    - 向该地址转少量 ETH（链上余额，用于部分场景）
 *    - 调用 entryPoint.depositTo(account) 把 ETH 存入 EntryPoint 的**账户存款**，
 *      用于由 EntryPoint 代扣的 gas（与 EOA 直接付 gas 不同）。
 *    - 当设置 PAYMASTER_SERVICE_URL（启用 Paymaster 代付）时，会跳过上述账户 prefund/deposit。
 *
 * ---------------------------------------------------------------------------
 * 二、「转账 / 调合约」在本脚本里对应什么
 * ---------------------------------------------------------------------------
 * - 对 AA 地址的 prefund：`ethersSigner.sendTransaction({ to: myAddress, value })`
 *   这是普通转账，给**智能合约账户**充值链上 ETH。
 * - 业务调用：`TestCounter__factory.connect(..., aasigner).justemit()`
 *   这里 connect 的 signer 是 AASigner，因此**不是** EOA 直接发交易，
 *   而是走 AASigner.sendTransaction → 组 UserOperation → sendUserOp
 *   （本地为 EntryPoint.handleOps，远端为 eth_sendUserOperation）。
 * - UserOp 的 callData 实际是 SimpleAccount.execute(to, value, data)，
 *   即「账户合约代你执行」对 TestCounter 的调用（可带 value，即内部再转 ETH）。
 * - Native（原生币）转账：aasigner.sendTransaction({ to, value, data: '0x' })，由账户合约向 to 转链上 native balance（eth_getBalance，非 ERC-20）。
 * - 当前脚本默认注释了 Native 转账示例，便于使用无 native 余额账户验证 Paymaster 代付创建与执行流程。
 *
 * ---------------------------------------------------------------------------
 * 三、「签名」发生在哪里、签的是什么
 * ---------------------------------------------------------------------------
 * - AA 账户合约**不**用 secp256k1 签「以太坊交易」；链上验证的是**UserOperation**。
 * - 具体在 AASigner._createUserOperation 末尾：`fillAndSign(userOp, this.signer, entryPoint)`：
 *    用底层 ethersSigner（owner EOA）对 UserOp 摘要签名；摘要依赖
 *    getUserOpHash(userOp, entryPointAddress, chainId)（见 test/UserOp.ts）。
 * - AASigner 故意不支持 signMessage / signTransaction，因为对外语义是「用 AA 发交易」，
 *   签名都封装在 UserOp 流程里。
 *
 * 运行：`yarn run runop [--network ...]`，可选环境变量 AA_URL（Bundler JSON-RPC）、AA_INDEX。
 */

import hre, { ethers } from 'hardhat'
import { objdump, packAccountGasLimits } from '../test/testutils'
import { AASigner, localUserOpSender, rpcUserOpSender, UserOpMiddleware } from './AASigner'
import { TestCounter__factory, EntryPoint__factory } from '../typechain'
import '../test/aa.init'
import { formatUnits, parseEther } from 'ethers/lib/utils'
import { BigNumber, providers } from 'ethers'
import { TransactionReceipt } from '@ethersproject/abstract-provider/src.ts/index';
import { UserOperation } from '../test/UserOperation'

function decodePaymasterAndData (paymasterAndData: string): Pick<UserOperation, 'paymaster' | 'paymasterVerificationGasLimit' | 'paymasterPostOpGasLimit' | 'paymasterData'> {
  const normalized = ethers.utils.hexlify(paymasterAndData)
  if (normalized.length < 2 + 40 + 32 + 32) {
    throw new Error(`invalid paymasterAndData length: ${normalized.length}`)
  }
  const paymaster = ethers.utils.getAddress(ethers.utils.hexDataSlice(normalized, 0, 20))
  const paymasterVerificationGasLimit = BigNumber.from(ethers.utils.hexDataSlice(normalized, 20, 36))
  const paymasterPostOpGasLimit = BigNumber.from(ethers.utils.hexDataSlice(normalized, 36, 52))
  const paymasterData = ethers.utils.hexDataSlice(normalized, 52)
  return { paymaster, paymasterVerificationGasLimit, paymasterPostOpGasLimit, paymasterData }
}

function toHex (value: any): string {
  return BigNumber.from(value ?? 0).toHexString()
}

// eslint-disable-next-line @typescript-eslint/no-floating-promises
(async () => {
  console.log('net=', hre.network.name)
  const aa_url = process.env.AA_URL
  const paymasterServiceUrl = process.env.PAYMASTER_SERVICE_URL
  const paymasterEnabled = paymasterServiceUrl != null

  // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
  if (aa_url == null && !process.env.FORCE_DEPLOY) {
    await hre.run('deploy')
    const chainId = await hre.getChainId()
    const localLikeChainIds = new Set(['1337', '31337', '9000'])
    if (!localLikeChainIds.has(chainId)) {
      console.log('chainid=', chainId)
      await hre.run('etherscan-verify')
    }
  }
  // EntryPoint：4337 入口合约；SimpleAccountFactory：用于 CREATE2 部署账户；TestCounter：被调用的业务合约。
  const [entryPointAddress, testCounterAddress, accountFactoryAddress] = await Promise.all([
    hre.deployments.get('EntryPoint').then(d => d.address),
    hre.deployments.get('TestCounter').then(d => d.address),
    hre.deployments.get('SimpleAccountFactory').then(d => d.address)
  ])

  console.log('entryPointAddress:', entryPointAddress, 'testCounterAddress:', testCounterAddress)
  const provider = ethers.provider
  // 底层 EOA：仅作为 SimpleAccount 的 owner，用于对 UserOp 签名；真正对外「发交易」的是 AASigner。
  const ethersSigner = provider.getSigner(0)
  const prefundAccountAddress = await ethersSigner.getAddress()
  const prefundAccountBalance = await provider.getBalance(prefundAccountAddress)
  console.log('using prefund account address', prefundAccountAddress, 'with balance', prefundAccountBalance.toString())

  // 如何把 UserOp 提交上链：远端走 Bundler 的 eth_sendUserOperation；本地则直接用 EOA 调 EntryPoint.handleOps（测试用）。
  let sendUserOp

  if (aa_url != null) {
    const newprovider = new providers.JsonRpcProvider(aa_url)
    sendUserOp = rpcUserOpSender(newprovider, entryPointAddress)
    const supportedEntryPoints: string[] = await newprovider.send('eth_supportedEntryPoints', []).then(ret => ret.map(ethers.utils.getAddress))
    console.log('node supported EntryPoints=', supportedEntryPoints)
    if (!supportedEntryPoints.includes(entryPointAddress)) {
      console.error('ERROR: node', aa_url, 'does not support our EntryPoint')
    }
  } else { sendUserOp = localUserOpSender(entryPointAddress, ethersSigner) }

  let userOpMiddleware: UserOpMiddleware | undefined
  if (paymasterServiceUrl != null) {
    const paymasterProvider = new providers.JsonRpcProvider(paymasterServiceUrl)
    const paymasterVerificationGasLimit = process.env.PAYMASTER_VERIFICATION_GAS_LIMIT ?? '300000'
    const paymasterPostOpGasLimit = process.env.PAYMASTER_POSTOP_GAS_LIMIT ?? '50000'
    const normalizedServiceUrl = paymasterServiceUrl.replace(/\/+$/, '')

    const sponsorByRestApi = async (baseUserOp: Partial<UserOperation>): Promise<any> => {
      const verificationGas = baseUserOp.verificationGasLimit ?? paymasterVerificationGasLimit
      const callGas = baseUserOp.callGasLimit ?? 0
      const maxPriorityFeePerGas = baseUserOp.maxPriorityFeePerGas ?? 1e9
      const maxFeePerGas = baseUserOp.maxFeePerGas ?? maxPriorityFeePerGas
      const payload = {
        userOp: {
          sender: baseUserOp.sender,
          nonce: toHex(baseUserOp.nonce),
          initCode: baseUserOp.initCode ?? '0x',
          callData: baseUserOp.callData ?? '0x',
          accountGasLimits: packAccountGasLimits(verificationGas, callGas),
          preVerificationGas: toHex(baseUserOp.preVerificationGas),
          gasFees: packAccountGasLimits(maxPriorityFeePerGas, maxFeePerGas),
          paymasterVerificationGasLimit: toHex(paymasterVerificationGasLimit),
          paymasterPostOpGasLimit: toHex(paymasterPostOpGasLimit)
        }
      }
      const resp = await fetch(`${normalizedServiceUrl}/api/paymaster/sponsor`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
      if (!resp.ok) {
        throw new Error(`paymaster sponsor REST failed: ${resp.status} ${await resp.text()}`)
      }
      return await resp.json()
    }

    userOpMiddleware = async (baseUserOp) => {
      let sponsorResult: any
      try {
        sponsorResult = await paymasterProvider.send('pm_sponsorUserOperation', [baseUserOp, entryPointAddress]).catch(e => {
          throw e.error ?? e
        })
      } catch (jsonRpcError: any) {
        sponsorResult = await sponsorByRestApi(baseUserOp).catch(restError => {
          throw new Error(`paymaster sponsor failed (json-rpc + rest): ${jsonRpcError?.message ?? jsonRpcError}; ${restError instanceof Error ? restError.message : String(restError)}`)
        })
      }
      const sponsoredUserOp: Partial<UserOperation> = { ...baseUserOp }
      let usedPaymasterAndData = false
      if (sponsorResult?.paymasterAndData != null) {
        usedPaymasterAndData = true
        Object.assign(sponsoredUserOp, decodePaymasterAndData(sponsorResult.paymasterAndData))
      }
      if (sponsorResult?.paymaster != null) sponsoredUserOp.paymaster = sponsorResult.paymaster
      if (sponsorResult?.paymasterData != null) sponsoredUserOp.paymasterData = sponsorResult.paymasterData
      if (sponsorResult?.paymasterVerificationGasLimit != null) sponsoredUserOp.paymasterVerificationGasLimit = sponsorResult.paymasterVerificationGasLimit
      if (sponsorResult?.paymasterPostOpGasLimit != null) sponsoredUserOp.paymasterPostOpGasLimit = sponsorResult.paymasterPostOpGasLimit
      if (sponsorResult?.callGasLimit != null) sponsoredUserOp.callGasLimit = sponsorResult.callGasLimit
      if (sponsorResult?.verificationGasLimit != null) sponsoredUserOp.verificationGasLimit = sponsorResult.verificationGasLimit
      if (sponsorResult?.preVerificationGas != null) sponsoredUserOp.preVerificationGas = sponsorResult.preVerificationGas
      if (sponsorResult?.maxFeePerGas != null) sponsoredUserOp.maxFeePerGas = sponsorResult.maxFeePerGas
      if (sponsorResult?.maxPriorityFeePerGas != null) sponsoredUserOp.maxPriorityFeePerGas = sponsorResult.maxPriorityFeePerGas
      const resolvedPaymaster = sponsoredUserOp.paymaster == null ? 'none' : ethers.utils.getAddress(sponsoredUserOp.paymaster as string)
      console.log('paymaster sponsor result:', { paymaster: resolvedPaymaster, source: usedPaymasterAndData ? 'paymasterAndData' : 'separate-fields' })
      return sponsoredUserOp
    }
    console.log('paymaster enabled via PAYMASTER_SERVICE_URL=', paymasterServiceUrl)
  } else {
    console.log('paymaster disabled: PAYMASTER_SERVICE_URL not set')
  }

  // salt/index：同一 owner 可派生多个不同 AA 地址（factory 内 salt 通常包含 index）。
  const index = parseInt(process.env.AA_INDEX ?? '0')
  console.log('using account index (AA_INDEX)', index)
  // 包装层：对外表现为 ethers Signer，对内把每笔 sendTransaction 转成 UserOperation 并由 sendUserOp 提交。
  const aasigner = new AASigner(ethersSigner, entryPointAddress, sendUserOp, accountFactoryAddress, index, provider, userOpMiddleware)
  // 若账户已在链上部署，可改为 connectAccountAddress 固定地址，不再依赖 factory 推导。
  // await aasigner.connectAccountAddress(accountAddress)
  const myAddress = await aasigner.getAddress()
  // 给 AA 合约地址转 ETH（链上 balance），与下面 EntryPoint 存款（deposit）是两条不同的资金池。
  if (!paymasterEnabled && await provider.getBalance(myAddress) < parseEther('0.01')) {
    console.log('prefund account')
    await ethersSigner.sendTransaction({ to: myAddress, value: parseEther('0.01') })
  } else if (paymasterEnabled) {
    console.log('paymaster mode: skip AA wallet prefund')
  }

  // EntryPoint 上的 deposit：Bundler/EntryPoint 执行 UserOp 时从该余额扣 gas（本示例用 EOA 帮账户存）。
  const entryPoint = EntryPoint__factory.connect(entryPointAddress, ethersSigner)
  console.log('account address=', myAddress)
  let preDeposit = await entryPoint.balanceOf(myAddress)
  console.log('current deposit=', preDeposit, 'current balance', await provider.getBalance(myAddress))

  if (!paymasterEnabled && preDeposit.lte(parseEther('0.005'))) {
    console.log('depositing for account')
    await entryPoint.depositTo(myAddress, { value: parseEther('0.01') })
    preDeposit = await entryPoint.balanceOf(myAddress)
  } else if (paymasterEnabled) {
    console.log('paymaster mode: skip account depositTo')
  }

  // 关键：用 aasigner 连接合约 → justemit() 会触发 AASigner.sendTransaction → 组包 + fillAndSign(owner) + sendUserOp。
  const testCounter = TestCounter__factory.connect(testCounterAddress, aasigner)

  const prebalance = await provider.getBalance(myAddress)
  console.log('balance=', prebalance.div(1e9).toString(), 'deposit=', preDeposit.div(1e9).toString())

  /*
   * Native 转账流程先停用：
   * 目标是让没有 native 币的账户也能直接创建 AA 钱包并使用 Paymaster 代付 gas。
   */
  // const nativeTransferRecipient = '0x102e92fd4e0290e2a7412037b25b917063961562'
  // const nativeTransferAmount = parseEther('0.01')
  // const recipientNativeBefore = await provider.getBalance(nativeTransferRecipient)
  // let aaWalletNative = await provider.getBalance(myAddress)
  // if (aaWalletNative.lt(nativeTransferAmount)) {
  //   console.log('prefund AA wallet (Native) for transfer')
  //   await ethersSigner.sendTransaction({ to: myAddress, value: nativeTransferAmount.sub(aaWalletNative) })
  //   aaWalletNative = await provider.getBalance(myAddress)
  // }
  // console.log('Native transfer:', formatUnits(nativeTransferAmount, 'ether'), 'Native →', nativeTransferRecipient)
  // const nativeTransferResp = await aasigner.sendTransaction({
  //   to: nativeTransferRecipient,
  //   value: nativeTransferAmount,
  //   data: '0x'
  // })
  // console.log('Native transfer userOpHash=', nativeTransferResp.hash)
  // const nativeTransferRcpt = await nativeTransferResp.wait()
  // const recipientNativeAfter = await provider.getBalance(nativeTransferRecipient)
  // const nativeDeltaWei = recipientNativeAfter.sub(recipientNativeBefore)
  // console.log(
  //   'Native transfer mined, handleOps txHash=', nativeTransferRcpt.transactionHash,
  //   'recipient Native before/after (ether)=', formatUnits(recipientNativeBefore, 'ether'), '/', formatUnits(recipientNativeAfter, 'ether'),
  //   'delta(wei)=', nativeDeltaWei.toString()
  // )
  // console.log('Verify on explorer: address **Native balance**, not ERC-20 Token tab.')

  console.log('estimate direct call', { gasUsed: await testCounter.connect(ethersSigner).estimateGas.justemit().then(t => t.toNumber()) })
  // ret.hash 此处为 userOpHash（见 AASigner.userEventResponse），不是传统 tx hash；上链后 rcpt.transactionHash 才是 bundle 交易哈希。
  const ret = await testCounter.justemit()
  console.log('waiting for mine, hash (reqId)=', ret.hash)
  const rcpt = await ret.wait()
  const netname = await provider.getNetwork().then(net => net.name)
  if (netname !== 'unknown') {
    console.log('rcpt', rcpt.transactionHash, `https://dashboard.tenderly.co/tx/${netname}/${rcpt.transactionHash}/gas-usage`)
  }
  const gasPaid = prebalance.sub(await provider.getBalance(myAddress))
  const depositPaid = preDeposit.sub(await entryPoint.balanceOf(myAddress))
  console.log('paid (from balance)=', formatUnits(gasPaid, 'gwei'), 'paid (from deposit)', depositPaid.div(1e9).toString(), 'gasUsed=', rcpt.gasUsed)
  const logs = await entryPoint.queryFilter('*' as any, rcpt.blockNumber, rcpt.blockNumber)
  console.log(logs.map((e: any) => ({ ev: e.event, ...objdump(e.args!) })))
  console.log('1st run gas used:', await evInfo(rcpt))

  const ret1 = await testCounter.justemit()
  const rcpt2 = await ret1.wait()
  console.log('2nd run:', await evInfo(rcpt2))

  async function evInfo (rcpt: TransactionReceipt): Promise<any> {
    // TODO: checking only latest block...
    const block = rcpt.blockNumber
    const ev = await entryPoint.queryFilter(entryPoint.filters.UserOperationEvent(), block, block)
    // if (ev.length === 0) return {}
    return ev.map(event => {
      const { nonce, actualGasUsed } = event.args
      const gasUsed = rcpt.gasUsed.toNumber()
      return { nonce: nonce.toNumber(), gasPaid, gasUsed: gasUsed, diff: gasUsed - actualGasUsed.toNumber() }
    })
  }
})()
