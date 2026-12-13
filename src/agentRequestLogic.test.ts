import {describe,expect,it} from "vitest";
import {agentActionError,requestActions,requestStatus,type AgentRequestState} from "./agentRequestLogic";
const request=(state:AgentRequestState["state"],extra:Partial<AgentRequestState>={}):AgentRequestState=>({id:"r",state,can_cancel:true,can_resend:true,can_poll:true,resend_id:null,...extra});
describe("outgoing agent request controls",()=>{
  it("offers host cancellation and only deliberate uncertain resends",()=>{
    expect(requestActions(request("open"),true)).toEqual({cancel:true,resend:false});
    expect(requestActions(request("uncertain"),true)).toEqual({cancel:true,resend:true});
    expect(requestActions(request("uncertain",{resend_id:"new"}),true).resend).toBe(false);
    for(const state of ["sending","cancelling","cancel_requested","cancel_unconfirmed","finished","expired"] as const)expect(requestActions(request(state),true)).toEqual({cancel:false,resend:false});
  });
  it("never grants guest controls, even for server flags that offer them",()=>{
    expect(requestActions(request("uncertain"),false)).toEqual({cancel:false,resend:false});
  });
  it("describes notice delivery without claiming that remote work stopped",()=>{
    expect(requestStatus(request("cancel_requested"))).toBe("Cancellation requested");
    expect(requestStatus(request("cancel_unconfirmed"))).toBe("Cancellation unconfirmed");
    expect(requestStatus(request("uncertain",{resend_id:"new"}))).toContain("Resent as a new request");
  });
});

it("explains known rejections without exposing arbitrary error bodies",()=>{
  expect(agentActionError({kind:"invalid",message:"requests are paused by Stop"})).toContain("Resume before resending");
  expect(agentActionError({kind:"invalid",message:"wait for an answer before sending another request"})).toContain("Eight requests");
  expect(agentActionError({kind:"invalid",message:"the recipient changed; check the request before sending again"})).toContain("recipient changed");
  expect(agentActionError({kind:"invalid",message:"this request is no longer open"})).toBe("This request is no longer open.");
  for(const error of [null,{kind:"invalid",message:"secret raw body"},{kind:"failed",message:"secret raw body"}])expect(agentActionError(error)).toBe("Couldn’t confirm this action. Check the recipient before trying again.");
});
