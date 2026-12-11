#!/usr/bin/env bash
# Integration branch: every merged feature switched on against fakes. Usage: ./dev.sh api | test [files] | plans-api | plans-test
# Local test harness: runs the API and tests against fake partner services (all values are fakes, never real keys).
cd $(dirname $0)/../api
export DATABASE_URL=postgres://hb:hb@127.0.0.1:5432/haulbook_fint JWT_SECRET=sim-secret-0123456789abcdef SETUP_KEY=setup-local CRON_SECRET=cron-local
FEAT="QBO_API_BASE=http://127.0.0.1:4190 QBO_OAUTH_BASE=http://127.0.0.1:4190 QBO_TOKEN_KEY=test-token-key-0123456789abcdef0123456789 QBO_WEBHOOK_VERIFIER=test-verifier QBO_CLIENT_ID=x QBO_CLIENT_SECRET=y RESEND_API_KEY=re_test_x EMAIL_FROM=billing@mail.haulbook.test RESEND_API_BASE=http://127.0.0.1:4191 RESEND_WEBHOOK_SECRET=whsec_aGF1bGJvb2stZjAxLXRlc3Qtd2ViaG9vay1zZWNyZXQ= INBOUND_EMAIL_DOMAIN=in.haulbook.test MILEAGE_PROVIDER=here HERE_API_KEY=here_test_x HERE_GEOCODE_URL=http://127.0.0.1:4192 HERE_ROUTER_URL=http://127.0.0.1:4192 EXPO_ACCESS_TOKEN=expo_test_x EXPO_PUSH_API_BASE=http://127.0.0.1:4193 FMCSA_WEBKEY=wk_test_x FMCSA_API_BASE=http://127.0.0.1:4194 NETWORK_DTP=true INTEGRATIONS_KEY=ik_test_x TELEMATICS_PROVIDERS=samsara,motive,geotab SAMSARA_CLIENT_ID=samsara_test_x SAMSARA_CLIENT_SECRET=samsara_secret_x SAMSARA_API_BASE=http://127.0.0.1:4195/samsara MOTIVE_CLIENT_ID=motive_test_x MOTIVE_CLIENT_SECRET=motive_secret_x MOTIVE_API_BASE=http://127.0.0.1:4195/motive GEOTAB_API_BASE=http://127.0.0.1:4195/geotab MAPBOX_SERVER_TOKEN=sk.test_x MAPBOX_API_BASE=http://127.0.0.1:4196"
case "$1" in
  api) export PORT=3290 PUBLIC_URL=http://127.0.0.1:3290 $FEAT; exec bun src/index.ts ;;
  plans-api) export PORT=3390 PUBLIC_URL=http://127.0.0.1:3390 BILLING_ENFORCE=true STRIPE_SECRET_KEY=sk_test_x STRIPE_API_BASE=http://127.0.0.1:4290 STRIPE_WEBHOOK_SECRET=whsec_test PLATFORM_ADMIN_TOKEN=admin-test; exec bun src/index.ts ;;
  test) shift; API_URL=http://127.0.0.1:3290 FAKE_QBO_PORT=4190 FAKE_STRIPE_PORT=4290 FAKE_RESEND_PORT=4191 FAKE_HERE_PORT=4192 FAKE_EXPO_PORT=4193 FAKE_FMCSA_PORT=4194 FAKE_ELD_PORT=4195 FAKE_MAPBOX_PORT=4196 RESEND_WEBHOOK_SECRET=whsec_aGF1bGJvb2stZjAxLXRlc3Qtd2ViaG9vay1zZWNyZXQ= bun test "$@" ;;
  plans-test) API_URL=http://127.0.0.1:3390 FAKE_STRIPE_PORT=4290 PLANS_TESTS=1 bun test test/plans.test.ts ;;
esac
