# The local chain of this rehearsal: one node, no parent chain, the settings of our test chain (ArbOS 51, rollup mode, no debug precompiles).
# Sourced by run.sh. Nothing here knows the test chain, its server or its keys.
VOLUME=rehearsal-data; NAME=rehearsal-node; RPC=http://127.0.0.1:8547
OWNER=0x3f1Eae7D46d88F08fc2F8ed27FCb2AB183EB2d0E          # the public key of Nitro's own --dev chains; it holds nothing anywhere
export KEY=0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659
CHAIN=60531373273                                         # the id of the test chain, so that contexts and proofs are made for the same number

config() { # the same fields as chain-sdk's prepareChainConfig writes for the test chain
  node -e '
    const fs=require("fs"),[dir,owner,id]=process.argv.slice(1);
    const c={chainId:Number(id),homesteadBlock:0,daoForkBlock:null,daoForkSupport:true,eip150Block:0,eip150Hash:"0x"+"00".repeat(32),eip155Block:0,eip158Block:0,byzantiumBlock:0,constantinopleBlock:0,petersburgBlock:0,istanbulBlock:0,muirGlacierBlock:0,berlinBlock:0,londonBlock:0,clique:{period:0,epoch:0},arbitrum:{EnableArbOS:true,AllowDebugPrecompiles:false,DataAvailabilityCommittee:false,InitialArbOSVersion:51,GenesisBlockNum:0,MaxCodeSize:24576,MaxInitCodeSize:49152,InitialChainOwner:owner}};
    fs.writeFileSync(dir+"/genesis.json",JSON.stringify({serializedChainConfig:JSON.stringify(c),nonce:"0x1",timestamp:"0x0",extraData:"0x",gasLimit:"0x4000000000000",difficulty:"0x1",alloc:{[owner]:{balance:"0x"+(1000000n*10n**18n).toString(16)}}},null,1));
    fs.writeFileSync(dir+"/chain-info.json",JSON.stringify([{"chain-name":"latheon-rehearsal","parent-chain-id":1337,"parent-chain-is-arbitrum":false,"chain-config":c}],null,1));
  ' "$1" "$OWNER" "$CHAIN"
}
FLAGS=(--chain.id=$CHAIN --chain.name=latheon-rehearsal --chain.info-files=/cfg/chain-info.json --parent-chain.id=1337 --persistent.chain=/home/user/.arbitrum/rehearsal
  --node.dangerous.no-l1-listener --node.parent-chain-reader.enable=false --node.sequencer --execution.sequencer.enable --node.dangerous.no-sequencer-coordinator --node.staker.enable=false)

init() { # init IMAGE: creates the chain from genesis.json and quits
  docker volume create "$2" > /dev/null; docker run --rm -u 0 -v "$2:/d" --entrypoint chown "$1" -R 1000:1000 /d
  docker run --rm -v "$2:/home/user/.arbitrum" -v "$CFG:/cfg:ro" "$1" "${FLAGS[@]}" --init.empty=false --init.genesis-json-file=/cfg/genesis.json --init.then-quit
}
start() { # start IMAGE [VOLUME [FLAG...]]. --init.dev-init on an existing database changes nothing; it only lets a node without a parent chain write its first message
  local volume=${2:-$VOLUME}
  docker run -d --name $NAME --network host -v "$volume:/home/user/.arbitrum" -v "$CFG:/cfg:ro" "$1" "${FLAGS[@]}" --init.empty=false --init.dev-init --init.dev-init-address=$OWNER \
    --http.addr=127.0.0.1 --http.port=8547 --http.api=net,web3,eth,arb --node.transaction-streamer.track-block-metadata-from=1 "${@:3}" > /dev/null
  for _ in $(seq 1 90); do curl -s -m 2 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' $RPC | grep -q result && return 0
    docker ps -q --filter name=$NAME | grep -q . || break; sleep 1; done
  echo "the node did not start:"; docker logs $NAME 2>&1 | tail -30; return 1
}
stop() { docker stop -t 60 $NAME > /dev/null 2>&1 || true; docker logs $NAME >> "$OUT/node.log" 2>&1 || true; docker rm $NAME > /dev/null 2>&1 || true; }
