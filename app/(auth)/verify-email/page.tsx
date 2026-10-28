import {AuthPage,type AuthSearch} from '../AuthPage';
export const dynamic='force-dynamic';
export const metadata={title:'Verify email',robots:{index:false,follow:false}};
export default function Page({searchParams}:{searchParams:AuthSearch}){return <AuthPage mode="verify" searchParams={searchParams}/>;}
