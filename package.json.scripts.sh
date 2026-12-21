################################################################################
### This file contains the shell scripts that are run by the package manager (bun).
### because it is easier to write shell scripts here than in the package.json file.
### The scripts are called by running `bun run <script-name>`.
### Every script in package.json should contain the same code:
###   "script-name": ". \"$(dirname \"$npm_package_json\")/package.json.scripts.sh\" && $( echo ${npm_lifecycle_event} | tr ':' '_' )"
### Let me explain this:
###  * . will source this file
###  * $(dirname "$npm_package_json") will make sure we'll read it relative to the root of the project
###  * $( echo ${npm_lifecycle_event} | tr ':' '_' )
###    will call the function with the same name as the current script name (${npm_lifecycle_event})
###    but it will replace any colons with an underscore to translate the script name
###    into a valid POSIX shell function name
###
### sri4node runs on Bun only: run the scripts with 'bun run <script-name>'.
### Every tool (mocha, tsc, eslint) is started with bun explicitly, because their
### bin scripts have a '#!/usr/bin/env node' shebang.
################################################################################

PROJECT_ROOT="$(dirname "${npm_package_json}")"

# run_mocha -> runs the test suite with mocha on Bun, extra arguments are passed to mocha
run_mocha() {
  # Bun runs TypeScript itself: no ts-node or tsx needed.
  # bunConsoleShim must be loaded before sri4node, cfr. the comment in that file.
  bun ./node_modules/.bin/mocha --timeout 10000 --exit \
    --require ./test/bunConsoleShim.ts ./test/tests.ts "$@"
}

# prepare -> will set the git core.hooksPath to ./git-hooks
prepare() {
  ( 
    case "$(pwd)" in 
      *"/node_modules"*) echo 'Not setting git core.hooksPath (installed as a dependency)';; 
      *) git config core.hooksPath ./git-hooks && echo git core.hooksPath has been set to: $(git config core.hooksPath);;
    esac 
  )
  ( 
    [ "$(ls ./dist)" = "" ] && bun run build && touch ./dist/CREATED_BY_PREPARE ) || echo "[sri4node prepare script] dist/ folder already exists"
}

# prebuild -> will clean the dist folder
prebuild() {
  bun run clean
}

# build -> bundles the project with Bun (ESM, for the Bun runtime, dependencies stay external)
#          and generates the type definitions with tsc
build() {
  # --outdir + --entry-naming: with --outfile, bun build 1.4 writes the bundle to the project root
  bun build ./index.ts --target=bun --format=esm --packages=external --sourcemap=linked \
    --outdir=./dist --entry-naming=sri4node.js &&
    bun ./node_modules/.bin/tsc --emitDeclarationOnly --declaration
}

# clean -> will remove the dist folder
clean() {
  rm -rf ./dist
}

# pretest:old -> will clean the dist folder, create the ./dist/js folder and run the postbuild script
pretest_old() {
  bun run clean && mkdir -p ./dist/js && bun run postbuild && (bun run test:cleanup || /bin/true)
}

# pretest -> will build the project and run the test:cleanup script
pretest() {
  bun run build && (bun run test:cleanup || /bin/true)
}

# test -> will run the tests
test() {
  if [ "$1" != "" ]; then
    PICK="--pick ${@}"
    echo "$PICK\n"
  fi

  bun run test:cleanup
  ( cd ${PROJECT_ROOT}/docker && SRI4NODE_TESTS_BUN_VERSION=$(bun --version) docker compose up --wait sri4nodepostgresdbfortests ) &&
    run_mocha ${PICK}
  R=$?
  bun run test:cleanup
  echo '\n\n********\nDid you know you can run only a subset of the tests?\n  Example: bun run test ./testBatch.ts\n********\n'
  return $R
}

# test:ts -> runs the tests against the TypeScript sources instead of the bundle
#            (the same as SRI4NODE_TEST_MODULE_TYPE=TS with the test script, but without having
#            to set an environment variable, so it can be allowed as one exact command)
test_ts() {
  (
    export SRI4NODE_TEST_MODULE_TYPE=TS
    test "$@"
  )
}

# test:on_docker -> will run the tests on docker
#                   given the bun and postgres (docker container) versions as arguments
# Example: bun run test:on_docker [--continue] 1,15-alpine 1,18-alpine latest,17
#         The --continue flag will make the script continue running the tests even if one of them fails
test_on_docker() {
  if [ "$1" = '--continue' ]; then
    printf "\e[1;36m%s\e[0m\n" "  ======== --continue flag detected ========"
    local CONTINUE='true'
    shift 1
  else
    printf "\e[1;36m%s\e[0m\n" "  ======== No --continue flag detected, tests will stop on first failure ========"
  fi

  local BUNANDPOSTGRESVERSIONS=$@
  if [ "$BUNANDPOSTGRESVERSIONS" = "" ]; then
    echo 'Error: pass 'bun,postgres' versions as arguments (example bun run test:on_docker [--continue] 1,15-alpine 1,18-alpine)'
    return 1
  fi

  (
    (bun run test:cleanup || true) &&
    cd ${PROJECT_ROOT}/docker &&
    for BUNANDPOSTGRESVERSION in $BUNANDPOSTGRESVERSIONS; do
      BUNVERSION=$(echo "$BUNANDPOSTGRESVERSION" | awk -F',' '{print $1}')
      POSTGRESVERSION=$(echo "$BUNANDPOSTGRESVERSION" | awk -F',' '{print $2}')
      echo
      printf "\e[1;33m%s\e[0m\n" "======== Running tests on bun ${BUNVERSION} and postgres ${POSTGRESVERSION} ========"
      echo
      export SRI4NODE_TESTS_POSTGRES_VERSION=$POSTGRESVERSION
      export SRI4NODE_TESTS_BUN_VERSION=$BUNVERSION
      # use exit code from sri4nodetests container, and ONLY RUN srinodetests container (hence the 2 times)
      docker compose up --exit-code-from sri4nodetests sri4nodetests
      EXITCODE=$?
      echo

      if [ ${EXITCODE} -eq 0 ]; then
        local MSG="$( printf "\e[1;33m%s\e[0m\n" "======== Tests on bun ${BUNVERSION} and postgres ${POSTGRESVERSION} were successful ========" )"
      else
        local MSG="$( printf "\e[1;31m%s\e[0m\n" "======== Tests on bun ${BUNVERSION} and postgres ${POSTGRESVERSION} FAILED with exit code $EXITCODE ========" )"
      fi
      ### bring the database server down, but keep the bun container (and its install cache)
      docker compose stop sri4nodepostgresdbfortests && docker compose rm -f sri4nodepostgresdbfortests
      printf "\n$MSG\n"
      local ALL_MESSAGES="$ALL_MESSAGES\n$MSG"
      [ $EXITCODE -eq 0 ] || [ "$CONTINUE" = 'true' ] || return $EXITCODE
    done
    bun run test:cleanup
    printf "============\nTEST RESULTS\n============\n\n${ALL_MESSAGES}\n"
  )
}

# test:inside_docker -> used to run the tests from inside a docker container,
#                       so not to be called by hand
test_inside_docker() {
  bun run build &&
    if [ "$1" != "" ]; then
      PICK="--pick ${@}"
      echo "$PICK\n"
    fi
  INSIDE_DOCKER='true' run_mocha ${PICK}
  R=$?
  echo '\n\n********\nDid you know you can run only a subset of the tests?\n  Example: bun run test ./testBatch.ts\n********\n'
  return $R
}

### test:bundles -> will run the tests against the TypeScript sources and against the bundle
###                 (dist/sri4node.js) to check whether the bundle is ok
test_bundles() {
  bun run test:ts &&
    SRI4NODE_TEST_MODULE_TYPE=BUNDLE bun run test
}

# test:cleanup -> will remove the test database
test_cleanup() {
  ( cd "${PROJECT_ROOT}/docker" && docker compose down --rmi=local --remove-orphans )
}

# test:performance -> will run the performance tests
test_performance() {
  bun ./node_modules/.bin/mocha --config .mocharc_performance.js --exit
}

# test:common -> will run the tests in the common folder
test_common() {
  bun run test $(cd ./test && find ./common -iname '*')
}

# lint -> will run eslint
lint() {
  bun ./node_modules/.bin/eslint sri4node.ts js test
}

# preversion -> will run the tests and build the project
# Do not use this script directly, use the release script instead
preversion() {
  if [ $(git symbolic-ref --short HEAD) != 'main' ]; then
    echo '[version] Bumping the version should only be done on the main branch.' && exit 1
  fi

  bun run test:bundles &&
  bun run build &&
  git add -f dist/
}

# version -> will check if the release notes are up to date and bump the version
# Do not use this script directly, use the release script instead
version() {
  if [ $(git symbolic-ref --short HEAD) != 'main' ]; then
    echo '[version] Bumping the version should only be done on the main branch.' && exit 1
  fi

  NEW_VERSION=$(bun -p 'require("./package.json").version')
  RELEASEDATESTR="$(date +'%d-%m-%Y')"

  if [ "$(grep "## version $NEW_VERSION ($RELEASEDATESTR)" RELEASENOTES.md)" = '' ]; then
    echo "[version] Make sure the new version ($NEW_VERSION) has release notes in RELEASENOTES.md and the date matches today." &&
    git reset &&
    exit 1
  fi
}

# postversion -> will push the changes and the tags
# Do not use this script directly, use the release script instead
postversion() {
  if [ $(git symbolic-ref --short HEAD) != 'main' ]; then
    echo '[version] Bumping the version should only be done on the main branch.' && exit 1
  fi

  git push && git push --tags
}

# release -> will bump the version and create a new release
# Example: bun run release minor
# This is the script to use to release a new version of the package !!!
# 'bun pm version' runs the preversion, version and postversion scripts above.
release() {
  echo "[release] $1"
  [ "$1" != 'major' ] && [ "$1" != 'minor' ] && [ "$1" != 'patch' ] && echo "We need 1 parameter with value major|minor|patch instead of '$1'.
Example: bun run release minor" && exit 1
  bun pm version $1 --message "Version %s

Changes:

"
}
