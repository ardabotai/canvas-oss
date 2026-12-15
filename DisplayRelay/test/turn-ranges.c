/* Regression against the actual pinned coturn range implementation. */
#include <assert.h>
#include <stdio.h>
#include "ns_turn_ioaddr.h"
static ioa_addr address(const char *s){ioa_addr a;assert(make_ioa_addr((const uint8_t*)s,0,&a)==0);return a;}
int main(void){
 ioa_addr max=address("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),zero=address("::"),public=address("198.51.100.77");
 ioa_addr_range broken;ioa_addr_range_set(&broken,&zero,&max);assert(ioa_addr_in_range(&broken,&public));
 ioa_addr_range safe[16];
 for(int i=0;i<16;i++){ioa_addr min=zero;((unsigned char*)&min.s6.sin6_addr)[i]=1;ioa_addr_range_set(&safe[i],&min,&max);assert(!ioa_addr_in_range(&safe[i],&public));}
 for(int byte=0;byte<16;byte++)for(int bit=0;bit<8;bit++){
  ioa_addr peer=zero;((unsigned char*)&peer.s6.sin6_addr)[byte]=1<<bit;int matches=0;
  for(int i=0;i<16;i++)matches+=ioa_addr_in_range(&safe[i],&peer);assert(matches>0);
 }
 puts("Actual coturn range regression: public IPv4 excluded, all 128 IPv6 single-bit boundaries covered");return 0;
}
