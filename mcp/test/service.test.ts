import assert from "node:assert/strict";
import { test } from "node:test";
import { GamblrService, payoutFor, toMultiplier, ToolError } from "../src/service.js";
import { baseWorld, DECLINED_USER, DEMO_USER, NO_CARD_USER } from "../src/store/fixtures.js";
import { MemoryStore } from "../src/store/memory.js";

const setup = (user = DEMO_USER) => {
    const store = new MemoryStore(baseWorld());
    return { store, svc: new GamblrService(store, user) };
};

async function rejects(p: Promise<unknown>, code: string) {
    await assert.rejects(p, (e: unknown) => e instanceof ToolError && e.code === code);
}

const fresh = (store: MemoryStore) => store.charges.filter((c) => !c.id.startsWith("ch_seed_"));

test("payout math matches the app's BetModal", () => {
    assert.equal(toMultiplier(-155), 1.64);
    assert.equal(toMultiplier(135), 2.35);
    assert.equal(payoutFor(50, -155), 82);
    assert.equal(payoutFor(40, -115), 74.4);
});

test("search hides started games unless asked", async () => {
    const { svc } = setup();
    assert.equal((await svc.searchGames({ team: "Bucks" })).count, 0);
    const r = await svc.searchGames({ team: "Bucks", include_started: true });
    assert.equal(r.count, 1);
    assert.equal(r.games[0].started, true);
});

test("city search is ambiguous across sports", async () => {
    const { svc } = setup();
    const teams = (await svc.searchGames({ team: "Boston" })).games.map((g) => g.game_id).sort();
    assert.deepEqual(teams, ["mlb_nyy_bos", "nba_lal_bos", "nhl_bos_mtl"]);
});

test("placeBet charges then records, rounding to cents", async () => {
    const { svc, store } = setup();
    const r = await svc.placeBet("nba_lal_bos", "los angeles lakers", 12.345);
    assert.equal(r.pick, "Los Angeles Lakers");
    assert.equal(r.stake, 12.35);
    assert.equal(fresh(store).length, 1);
    assert.equal(fresh(store)[0].amount_cents, 1235);
});

test("placeBet rejects bad input without charging", async () => {
    const { svc, store } = setup();
    await rejects(svc.placeBet("nba_lal_bos", "Boston Celtics", 1000), "invalid_stake");
    await rejects(svc.placeBet("nba_lal_bos", "Boston Celtics", 0.5), "invalid_stake");
    await rejects(svc.placeBet("nba_chi_mil", "Milwaukee Bucks", 20), "game_started");
    await rejects(svc.placeBet("nba_nyk_mia", "Miami Heat", 30), "duplicate_bet");
    await rejects(svc.placeBet("epl_ars_che", "Draw", 20), "invalid_team");
    await rejects(svc.placeBet("nope", "Arsenal", 20), "game_not_found");
    assert.equal(fresh(store).length, 0);
});

test("placeBet needs a working card", async () => {
    await rejects(setup(NO_CARD_USER).svc.placeBet("nba_lal_bos", "Boston Celtics", 20), "no_payment_method");
    const d = setup(DECLINED_USER);
    await rejects(d.svc.placeBet("epl_ars_che", "Arsenal", 25), "card_declined");
    assert.equal(d.store.world.predictions.filter((p) => p.from_user_id === DECLINED_USER).length, 0);
});

test("placeBet refunds when the insert fails", async () => {
    const { svc, store } = setup();
    store.insertPrediction = async () => {
        throw new Error("db down");
    };
    await rejects(svc.placeBet("nba_lal_bos", "Boston Celtics", 20), "insert_failed");
    assert.equal(fresh(store)[0].status, "refunded");
});

test("list_my_bets totals stakes", async () => {
    const r = await setup().svc.listMyBets();
    assert.equal(r.count, 2);
    assert.equal(r.total_staked, 55);
    assert.equal(r.bets.find((b) => b.pick === "Miami Heat")?.potential_payout, 110);
});

test("after a decline, the user can fix their card and retry", async () => {
    const { svc, store } = setup(DECLINED_USER);
    await rejects(svc.placeBet("epl_ars_che", "Arsenal", 25), "card_declined");
    store.world.cards.cus_riley = "card_visa_4242"; // user saves a working card
    const r = await svc.placeBet("epl_ars_che", "Arsenal", 25);
    assert.equal(r.status, "placed");
});

test("after a decline, the user can retry with a different stake", async () => {
    const { svc, store } = setup(DECLINED_USER);
    await rejects(svc.placeBet("epl_ars_che", "Arsenal", 25), "card_declined");
    store.world.cards.cus_riley = "card_visa_4242";
    const r = await svc.placeBet("epl_ars_che", "Arsenal", 10);
    assert.equal(r.stake, 10);
});

test("two simultaneous bets on one game: one bet, one net charge", async () => {
    const { svc, store } = setup();
    const results = await Promise.allSettled([
        svc.placeBet("nba_lal_bos", "Boston Celtics", 20),
        svc.placeBet("nba_lal_bos", "Los Angeles Lakers", 30),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal((rejected.reason as ToolError).code, "duplicate_bet");
    assert.equal(store.world.predictions.filter((p) => p.bet_id === "nba_lal_bos").length, 1);
    assert.equal(fresh(store).filter((c) => c.status === "succeeded").length, 1);
});

test("cancelBet refunds the charge and frees the game for a new bet", async () => {
    const { svc, store } = setup();
    await svc.placeBet("nba_lal_bos", "Boston Celtics", 20);
    const r = await svc.cancelBet("nba_lal_bos");
    assert.equal(r.status, "cancelled");
    assert.equal(r.refunded, 20);
    assert.equal(fresh(store)[0].status, "refunded");
    assert.equal(store.world.predictions.some((p) => p.bet_id === "nba_lal_bos"), false);
    await svc.placeBet("nba_lal_bos", "Los Angeles Lakers", 10); // can bet again
});

test("cancelBet refuses what it can't safely undo", async () => {
    const { svc, store } = setup();
    await rejects(svc.cancelBet("nba_lal_bos"), "bet_not_found");
    await rejects(svc.cancelBet("nope"), "game_not_found");
    // Simulate a bet whose payment can't be found: drop the seeded charge for it.
    store.world.charges = store.world.charges.filter((c) => c.metadata.bet_id !== "nba_nyk_mia");
    await rejects(svc.cancelBet("nba_nyk_mia"), "charge_not_found");
    assert.equal(store.world.predictions.some((p) => p.bet_id === "nba_nyk_mia"), true);
});

test("cancelBet keeps the bet if the refund fails", async () => {
    const { svc, store } = setup();
    await svc.placeBet("nba_lal_bos", "Boston Celtics", 20);
    store.refund = async () => { throw new Error("stripe down"); };
    await rejects(svc.cancelBet("nba_lal_bos"), "refund_failed");
    assert.equal(store.world.predictions.some((p) => p.bet_id === "nba_lal_bos"), true);
    assert.equal(fresh(store)[0].status, "succeeded");
});

test("two simultaneous cancels: one refund, no resurrected bet", async () => {
    const { svc, store } = setup();
    await svc.placeBet("nba_lal_bos", "Boston Celtics", 20);
    const results = await Promise.allSettled([svc.cancelBet("nba_lal_bos"), svc.cancelBet("nba_lal_bos")]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(fresh(store)[0].status, "refunded");
    assert.equal(store.world.predictions.some((p) => p.bet_id === "nba_lal_bos"), false);
});

// Two extra games the app would not serve: spreads only, and a moneyline
// priced for one team only. Kept out of the eval fixtures on purpose.
function setupWithUnpriced() {
    const world = baseWorld();
    world.games.push(
        {
            id: "nba_sac_uta",
            sport_key: "basketball_nba",
            sport_title: "NBA",
            home_team: "Sacramento Kings",
            away_team: "Utah Jazz",
            commence_time: "2026-03-15T02:00:00Z",
            markets: [
                {
                    key: "spreads",
                    outcomes: [
                        { name: "Sacramento Kings", price: -110, point: -6.5 },
                        { name: "Utah Jazz", price: -110, point: 6.5 },
                    ],
                },
            ],
        },
        {
            id: "nba_por_sas",
            sport_key: "basketball_nba",
            sport_title: "NBA",
            home_team: "Portland Trail Blazers",
            away_team: "San Antonio Spurs",
            commence_time: "2026-03-15T03:30:00Z",
            markets: [{ key: "h2h", outcomes: [{ name: "Portland Trail Blazers", price: 150 }] }],
        }
    );
    const store = new MemoryStore(world);
    return { store, svc: new GamblrService(store, DEMO_USER) };
}

test("spread prices are never reported as win odds", async () => {
    const g = await setupWithUnpriced().svc.getGame("nba_sac_uta");
    assert.deepEqual(g.moneyline, { "Sacramento Kings": null, "Utah Jazz": null });
});

test("search and list_sports leave out games without moneyline odds for both teams", async () => {
    const { svc } = setupWithUnpriced();
    assert.equal((await svc.searchGames({ team: "Kings" })).count, 0);
    assert.equal((await svc.searchGames({ team: "Spurs" })).count, 0);
    const nba = (await svc.listSports()).sports.find((s) => s.sport === "NBA");
    assert.equal(nba?.upcoming_games, 4); // Lakers, Knicks, Nuggets, Mavericks; not Kings or Blazers
});

test("place_bet refuses a team with no moneyline price, before charging", async () => {
    const { svc, store } = setupWithUnpriced();
    await rejects(svc.placeBet("nba_sac_uta", "Sacramento Kings", 20), "no_odds");
    await rejects(svc.placeBet("nba_por_sas", "San Antonio Spurs", 20), "no_odds");
    assert.equal(fresh(store).length, 0);
    assert.equal(store.world.predictions.length, 2); // only the two seeded bets
});
